'use client';

import { useMutation, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { fetchBookingVariantOptions } from '@/features/sales/sales-document-api';
import { cn } from '@/lib/utils';
import {
  ArrowLeft,
  Building2,
  CalendarDays,
  Car,
  Clock3,
  Flag,
  MapPin,
  Play,
  Save,
  UserRound,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { CatalogThumbnail } from '@/components/shared/catalog-thumbnail';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { resolveEntityImageUrl, useCatalogCoverUrls, useObjectImageUrls } from '@/lib/media-urls';
import { fallbackVehicleImage } from '@/lib/vehicle-image';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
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
import { salesConsultantKeys } from '@/features/sales-consultant/sales-consultant-cache';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import {
  flattenOptionPages,
  optionPagesQueryOptions,
  optionQueryOptions,
} from '@/lib/query/option-query';
import {
  createTestDrive,
  fetchTestDriveLeadOptions,
  fetchTestDriveVehicleOptions,
  type TestDriveLeadOption,
  type TestDriveVehicleOption,
} from './test-drive-workspace-api';
import {
  isValidTestDriveRegistration,
  normalizeTestDriveRegistration,
  sanitizeTestDriveRegistrationInput,
  TEST_DRIVE_REGISTRATION_MAX_LENGTH,
  TEST_DRIVE_REGISTRATION_MIN_LENGTH,
} from './test-drive-registration';

function nextHour() {
  const value = new Date(Date.now() + 3_600_000);
  value.setMinutes(0, 0, 0);
  return new Date(value.getTime() - value.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function saveErrorMessage(error: unknown) {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'object' && error && 'message' in error
        ? String(error.message)
        : String(error ?? '');
  if (message.includes('TEST_DRIVE_VEHICLE_UNAVAILABLE'))
    return 'That vehicle is no longer available. Select another vehicle and try again.';
  if (message.includes('TEST_DRIVE_VEHICLE_SCHEDULE_CONFLICT'))
    return 'That vehicle already has a test drive during this time. Choose another slot or vehicle.';
  if (message.includes('TEST_DRIVE_CONSULTANT_SCHEDULE_CONFLICT'))
    return 'You already have a test drive during this time. Choose another slot.';
  if (message.includes('INVALID_TEST_DRIVE_INPUT'))
    return 'Check the registration, schedule, duration, and location values before saving.';
  if (message.includes('TEST_DRIVE_SCOPE_DENIED'))
    return 'The selected customer or vehicle is outside your assigned scope.';
  return 'Could not save the test drive. Refresh the available vehicles and try again.';
}

export function TestDriveCreateView({
  initialLeadId,
  initialLeadSearch,
  onCancel,
  onSaved,
}: {
  initialLeadId?: string;
  initialLeadSearch?: string;
  onCancel: () => void;
  onSaved: () => void;
}) {
  const workspaceSession = useWorkspaceSession();
  const queryScope = workspaceQueryScope(workspaceSession);
  const [leadSearch, setLeadSearch] = useState(() => initialLeadSearch?.slice(0, 160) ?? '');
  const [leadId, setLeadId] = useState(() => initialLeadId ?? '');
  const [isBrowsingLeads, setIsBrowsingLeads] = useState(() => !initialLeadId);
  const [branchId, setBranchId] = useState('');
  const [vehicleSearch, setVehicleSearch] = useState('');
  const [stockUnitId, setStockUnitId] = useState('');
  // 'inventory': book the slot and model now; Inventory assigns a ready fleet car later.
  const [carMode, setCarMode] = useState<'pick' | 'inventory'>('pick');
  const [variantId, setVariantId] = useState('');
  const variantOptions = useQuery({
    queryKey: ['test-drive-variant-options', ...queryScope],
    queryFn: ({ signal }) => fetchBookingVariantOptions(null, signal),
    enabled: carMode === 'inventory',
    staleTime: 5 * 60_000,
  });
  const [scheduledAt, setScheduledAt] = useState(nextHour);
  const [duration, setDuration] = useState('60');
  const [registration, setRegistration] = useState('');
  const [startLocation, setStartLocation] = useState('');
  const [destination, setDestination] = useState('');
  const requestId = useRef<string | null>(null);
  const registrationInputRef = useRef<HTMLInputElement>(null);
  const debouncedLeadSearch = useDebouncedValue(leadSearch, 300);
  const debouncedVehicleSearch = useDebouncedValue(vehicleSearch, 300);
  const leads = useInfiniteQuery(
    optionPagesQueryOptions({
      queryKey: [
        ...salesConsultantKeys.testDriveLeadOptions(queryScope),
        'pages',
        debouncedLeadSearch,
      ],
      fetchRows: (offset, limit, signal) =>
        fetchTestDriveLeadOptions(debouncedLeadSearch, signal, { offset, limit }),
      enabled: isBrowsingLeads,
    }),
  );
  const leadsRows = flattenOptionPages(leads.data);
  // The picked lead is held here rather than derived from `leadsRows`. Typing a
  // new search replaces that page, and deriving from it made an already-chosen
  // customer read as "no longer available" without the user touching the field.
  const [pickedLead, setPickedLead] = useState<TestDriveLeadOption | null>(null);
  // Arriving from a lead ("New test drive" on that lead) seeds `leadId` from the
  // URL but has nothing to display for it. The option list is the 25 most
  // recently updated leads, so the one we came from is usually not in it and the
  // form used to report the customer as gone before the user touched anything.
  // Resolving the id directly is a separate lookup so it cannot be displaced by
  // whatever the user types into the search box afterwards.
  const seededLead = useQuery(
    optionQueryOptions({
      queryKey: [...salesConsultantKeys.testDriveLeadOptions(queryScope), 'seed', initialLeadId],
      queryFn: ({ signal }) => fetchTestDriveLeadOptions(initialLeadId ?? '', signal),
      enabled: Boolean(initialLeadId),
    }),
  );
  const seededMatch = initialLeadId
    ? (seededLead.data?.find((item) => item.lead_id === initialLeadId) ?? null)
    : null;
  const selectedLead =
    leadsRows?.find((item) => item.lead_id === leadId) ??
    pickedLead ??
    (leadId && leadId === initialLeadId ? seededMatch : null);
  // Until both lookups have settled we do not know whether the lead exists, and
  // saying it is gone while we are still asking is simply wrong.
  // The seeded lookup is authoritative for a lead supplied by the Sales lead
  // action. A concurrently slow type-ahead query must not keep that already
  // resolved lead unusable; it is only needed when the user changes the lead.
  const leadLookupPending =
    !selectedLead &&
    ((isBrowsingLeads && leads.isPending) ||
      (Boolean(initialLeadId) && leadId === initialLeadId && seededLead.isPending));
  const resolvedBranchId = branchId || selectedLead?.branch_id || '';
  const vehicles = useQuery(
    optionQueryOptions({
      queryKey: [
        ...salesConsultantKeys.testDriveVehicleOptions(queryScope),
        resolvedBranchId,
        debouncedVehicleSearch,
      ],
      // The selected lead can resolve immediately after this component mounts.
      // Passing React Query's transient observer signal here repeatedly aborted
      // the first vehicle request during that hand-off, leaving the picker in a
      // permanent loading state. This is a bounded 25-row option list; let its
      // request settle and key subsequent searches by branch/query instead.
      queryFn: () => fetchTestDriveVehicleOptions(resolvedBranchId, debouncedVehicleSearch),
      enabled: Boolean(resolvedBranchId),
    }),
  );
  const [pickedVehicle, setPickedVehicle] = useState<TestDriveVehicleOption | null>(null);
  const selectedVehicle =
    vehicles.data?.find((item) => item.stock_unit_id === stockUnitId) ?? pickedVehicle;
  const coverUrls = useCatalogCoverUrls([
    ...(vehicles.data ?? []).map((v) => v.cover_image_id),
    selectedVehicle?.cover_image_id,
  ]).data;
  const objectUrls = useObjectImageUrls([
    ...(vehicles.data ?? []).map((v) => v.photo_object_file_id),
    selectedVehicle?.photo_object_file_id,
  ]).data;
  const selectedVehicleThumb = selectedVehicle
    ? resolveEntityImageUrl({
        objectFileId: selectedVehicle.photo_object_file_id,
        coverImageId: selectedVehicle.cover_image_id,
        objectUrls,
        coverUrls,
        fallback: fallbackVehicleImage(selectedVehicle.model_name),
      })
    : null;
  const availableLeads = [
    ...(selectedLead && !leadsRows?.some((item) => item.lead_id === selectedLead.lead_id)
      ? [selectedLead]
      : []),
    ...(leadsRows ?? []),
  ];
  const leadOptions = availableLeads.map((item) => ({
    value: item.lead_id,
    label: item.customer_name,
    description: [
      item.phone ?? 'No phone',
      item.interested_model ?? 'Vehicle TBD',
      item.branch_name,
    ]
      .filter(Boolean)
      .join(' · '),
  }));
  const vehicleOptions = vehicles.data?.map((item) => ({
    value: item.stock_unit_id,
    label: `${item.brand_name} ${item.model_name} ${item.variant_name}`,
    description: [item.color ?? 'Colour N/A', item.vin].filter(Boolean).join(' · '),
  }));
  useEffect(() => {
    if (!stockUnitId) return;
    const frame = globalThis.requestAnimationFrame(() => {
      registrationInputRef.current?.focus({ preventScroll: true });
    });
    return () => globalThis.cancelAnimationFrame(frame);
  }, [stockUnitId]);
  const mutation = useMutation({
    mutationFn: () => {
      requestId.current ??= crypto.randomUUID();
      return createTestDrive({
        leadId,
        stockUnitId: carMode === 'pick' ? stockUnitId : null,
        variantId: carMode === 'inventory' ? variantId : null,
        scheduledAt: new Date(scheduledAt).toISOString(),
        expectedDurationMinutes: Number(duration),
        vehicleRegistration: normalizeTestDriveRegistration(registration),
        startLocation: startLocation.trim() ? { label: startLocation.trim() } : null,
        destination: destination.trim() ? { label: destination.trim() } : null,
        requestId: requestId.current,
      });
    },
    onSuccess: onSaved,
    onError: () => {
      // A changed retry must use a fresh idempotency key; otherwise the backend
      // correctly rejects the reused key with a different request fingerprint.
      requestId.current = null;
    },
  });
  const registrationValidationMessage = !registration.trim()
    ? 'Enter the vehicle registration number.'
    : !isValidTestDriveRegistration(registration)
      ? 'Use 4–24 letters, numbers, spaces, or hyphens only.'
      : null;
  const validationMessage = !leadId
    ? 'Select an assigned customer or lead.'
    : leadLookupPending
      ? 'Loading the selected customer…'
      : !selectedLead
        ? 'The selected customer is no longer available. Select the customer again.'
        : carMode === 'inventory'
          ? !variantId
            ? 'Choose the model the customer wants to drive.'
            : !scheduledAt
              ? 'Choose a date and time.'
              : Number(duration) < 15
                ? 'Expected duration must be at least 15 minutes.'
                : null
          : !stockUnitId
            ? 'Select an available test-drive vehicle.'
            : !selectedVehicle
              ? 'The selected vehicle is no longer available. Select another vehicle.'
              : !scheduledAt
                ? 'Choose a date and time.'
                : Number(duration) < 15
                  ? 'Expected duration must be at least 15 minutes.'
                  : registrationValidationMessage
                    ? registrationValidationMessage
                    : null;
  const valid = validationMessage === null;
  const submit = () => valid && mutation.mutate();
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <button onClick={onCancel} className="mb-2 flex items-center gap-1 text-sm text-primary">
            <ArrowLeft className="size-4" /> Test Drives
          </button>
          <h1 className="text-2xl font-bold tracking-tight text-heading">New Test Drive</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Schedule a test drive using an assigned opportunity and an available branch vehicle.
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button disabled={!valid || mutation.isPending} onClick={submit}>
            <Save className="size-4" /> {mutation.isPending ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </div>
      {mutation.isError && (
        <Alert variant="destructive">
          <AlertDescription>{saveErrorMessage(mutation.error)}</AlertDescription>
        </Alert>
      )}
      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,2fr)_360px]">
        <div className="space-y-4">
          <Section icon={UserRound} title="1. Customer">
            <div className="grid gap-4 md:grid-cols-2">
              <Field label="Find assigned customer or lead">
                <SearchSelect
                  value={leadId}
                  search={leadSearch}
                  onSearchChange={(value) => {
                    setIsBrowsingLeads(true);
                    setLeadSearch(value);
                  }}
                  options={leadOptions}
                  isPending={isBrowsingLeads && leads.isPending}
                  isFetching={isBrowsingLeads && leads.isFetching}
                  hasMore={leads.hasNextPage}
                  onLoadMore={() => void leads.fetchNextPage()}
                  isLoadingMore={leads.isFetchingNextPage}
                  isError={isBrowsingLeads && leads.isError}
                  placeholder="Select opportunity"
                  searchPlaceholder="Search customer, phone or interested model"
                  emptyMessage="No assigned customer or lead matches this search."
                  aria-label="Find assigned customer or lead"
                  onValueChange={(value) => {
                    requestId.current = null;
                    const option = leadsRows?.find((item) => item.lead_id === value) ?? null;
                    setPickedLead(option);
                    setLeadId(value);
                    setStockUnitId('');
                    setPickedVehicle(null);
                    setVehicleSearch('');
                    setRegistration('');
                    setBranchId(option?.branch_id ?? '');
                  }}
                />
              </Field>
              <Field label="Mobile">
                <Input
                  readOnly
                  value={selectedLead?.phone ?? ''}
                  placeholder="Filled from customer record"
                />
              </Field>
            </div>
          </Section>
          <Section icon={Car} title="2. Vehicle">
            <div className="mb-4 inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 text-xs">
              {(
                [
                  ['pick', 'Pick a car now'],
                  ['inventory', 'Inventory will assign the car'],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => {
                    requestId.current = null;
                    setCarMode(mode);
                  }}
                  className={cn(
                    'rounded-md px-3 py-1.5 font-medium transition-colors',
                    carMode === mode
                      ? 'bg-white text-heading shadow-xs'
                      : 'text-muted-foreground hover:text-heading',
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
            {carMode === 'inventory' ? (
              <div className="grid gap-4 md:grid-cols-2">
                <Field label="Model to test drive">
                  <Select
                    value={variantId}
                    onValueChange={(value) => {
                      requestId.current = null;
                      setVariantId(value);
                    }}
                  >
                    <SelectTrigger aria-label="Model to test drive">
                      <SelectValue
                        placeholder={variantOptions.isPending ? 'Loading models…' : 'Select model'}
                      />
                    </SelectTrigger>
                    <SelectContent>
                      {(variantOptions.data?.variants ?? []).map((variant) => (
                        <SelectItem key={variant.id} value={variant.id}>
                          {variant.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                <p className="self-end rounded-md bg-blue-50 px-3 py-2 text-xs text-blue-800">
                  Inventory gets a request and assigns a ready demo car with its registration. The
                  drive cannot start until a car is assigned; you will see it on the test drive.
                </p>
              </div>
            ) : (
              <div className="grid gap-4 md:grid-cols-2">
                <Field label="Available test-drive vehicle">
                  <SearchSelect
                    disabled={!resolvedBranchId}
                    value={stockUnitId}
                    search={vehicleSearch}
                    onSearchChange={setVehicleSearch}
                    options={vehicleOptions}
                    isPending={vehicles.isPending}
                    isFetching={vehicles.isFetching}
                    isError={vehicles.isError}
                    placeholder="Select available vehicle"
                    disabledMessage="Select customer first"
                    searchPlaceholder="Search model, variant, VIN or chassis"
                    emptyMessage="No test-drive vehicle is available in this branch right now."
                    aria-label="Available test-drive vehicle"
                    onValueChange={(value) => {
                      requestId.current = null;
                      setPickedVehicle(
                        vehicles.data?.find((item) => item.stock_unit_id === value) ?? null,
                      );
                      setStockUnitId(value);
                      setRegistration('');
                    }}
                  />
                </Field>
                <div className="space-y-2">
                  <Label htmlFor="test-drive-registration-number">
                    Registration number <span aria-hidden="true">*</span>
                    <span className="sr-only"> (required)</span>
                  </Label>
                  <Input
                    ref={registrationInputRef}
                    id="test-drive-registration-number"
                    type="text"
                    required
                    value={registration}
                    minLength={TEST_DRIVE_REGISTRATION_MIN_LENGTH}
                    maxLength={TEST_DRIVE_REGISTRATION_MAX_LENGTH}
                    autoCapitalize="characters"
                    autoComplete="off"
                    spellCheck={false}
                    inputMode="text"
                    className="cursor-text bg-background"
                    placeholder="KA 01 AB 1234"
                    aria-invalid={Boolean(stockUnitId && registrationValidationMessage)}
                    aria-describedby={
                      stockUnitId && registrationValidationMessage
                        ? 'test-drive-registration-help test-drive-registration-error'
                        : 'test-drive-registration-help'
                    }
                    onChange={(event) => {
                      requestId.current = null;
                      setRegistration(sanitizeTestDriveRegistrationInput(event.target.value));
                    }}
                  />
                  <p id="test-drive-registration-help" className="text-xs text-muted-foreground">
                    Enter the selected vehicle’s actual registration; it is not filled
                    automatically.
                  </p>
                  {stockUnitId && registrationValidationMessage && (
                    <p
                      id="test-drive-registration-error"
                      className="text-xs font-medium text-destructive"
                      role="alert"
                    >
                      {registrationValidationMessage}
                    </p>
                  )}
                </div>
              </div>
            )}
            {selectedVehicle && selectedVehicleThumb ? (
              <div className="mt-4 flex items-center gap-3.5 rounded-lg border border-slate-200/90 bg-slate-50/50 p-3">
                <CatalogThumbnail
                  src={selectedVehicleThumb}
                  alt={`${selectedVehicle.brand_name} ${selectedVehicle.model_name}`}
                  size="lg"
                />
                <div className="min-w-0 text-xs">
                  <p className="font-semibold text-heading">
                    {selectedVehicle.brand_name} {selectedVehicle.model_name} ·{' '}
                    {selectedVehicle.variant_name}
                  </p>
                  <p className="mt-0.5 text-muted-foreground">
                    {selectedVehicle.color ?? 'Colour not recorded'} ·{' '}
                    <span className="font-mono">{selectedVehicle.vin}</span>
                  </p>
                </div>
              </div>
            ) : null}
          </Section>
          <Section icon={CalendarDays} title="3. Schedule">
            <div className="grid gap-4 md:grid-cols-2">
              <Field label="Date and time">
                <Input
                  type="datetime-local"
                  value={scheduledAt}
                  onChange={(e) => setScheduledAt(e.target.value)}
                />
              </Field>
              <Field label="Expected duration">
                <Select value={duration} onValueChange={setDuration}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {[30, 45, 60, 90, 120].map((value) => (
                      <SelectItem key={value} value={String(value)}>
                        {value} minutes
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            </div>
          </Section>
          <Section icon={MapPin} title="4. Location">
            <div className="grid gap-4 md:grid-cols-2">
              <Field label="Start location">
                <Input
                  value={startLocation}
                  maxLength={240}
                  placeholder="Showroom entrance"
                  onChange={(e) => setStartLocation(e.target.value)}
                />
              </Field>
              <Field label="Customer / destination location">
                <Input
                  value={destination}
                  maxLength={240}
                  placeholder="Planned destination"
                  onChange={(e) => setDestination(e.target.value)}
                />
              </Field>
            </div>
          </Section>
        </div>
        <Card className="sticky top-20 shadow-none">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Flag className="size-4 text-blue-600" /> Test Drive Summary
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-5 text-sm">
            <Summary
              icon={UserRound}
              label="Customer"
              value={selectedLead?.customer_name ?? 'Select a customer'}
              sub={selectedLead?.phone ?? undefined}
            />
            {selectedVehicle && selectedVehicleThumb ? (
              <div className="flex items-center gap-3 rounded-lg border border-slate-200/80 bg-slate-50/40 p-2.5">
                <CatalogThumbnail
                  src={selectedVehicleThumb}
                  alt={`${selectedVehicle.brand_name} ${selectedVehicle.model_name}`}
                  size="md"
                />
                <div className="min-w-0">
                  <p className="text-xs text-muted-foreground">Vehicle</p>
                  <p className="truncate font-semibold text-heading">
                    {selectedVehicle.brand_name} {selectedVehicle.model_name}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    {selectedVehicle.variant_name} · {selectedVehicle.color ?? 'Colour N/A'}
                  </p>
                </div>
              </div>
            ) : (
              <Summary icon={Car} label="Vehicle" value="Select a vehicle" />
            )}
            <Summary
              icon={Building2}
              label="Branch"
              value={selectedLead?.branch_name ?? 'Assigned branch'}
            />
            <Summary
              icon={Clock3}
              label="Schedule"
              value={
                scheduledAt
                  ? new Intl.DateTimeFormat('en-IN', {
                      dateStyle: 'medium',
                      timeStyle: 'short',
                    }).format(new Date(scheduledAt))
                  : 'Select date and time'
              }
              sub={`${duration} minutes`}
            />
            <div className="rounded-lg border border-blue-200 bg-blue-50 p-3 text-xs text-blue-700">
              Only inventory currently available for test drives in the selected lead’s branch is
              shown.
            </div>
            {validationMessage && (
              <p className="text-xs font-medium text-amber-700">{validationMessage}</p>
            )}
            <Button className="w-full" disabled={!valid || mutation.isPending} onClick={submit}>
              <Play className="size-4" /> Save test drive
            </Button>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function Section({
  icon: Icon,
  title,
  children,
}: {
  icon: typeof UserRound;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <Card className="shadow-none">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <span className="grid size-8 place-items-center rounded-lg bg-blue-50 text-blue-600">
            <Icon className="size-4" />
          </span>
          {title}
        </CardTitle>
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}
function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-2">
      <Label>{label}</Label>
      {children}
    </div>
  );
}
function Summary({
  icon: Icon,
  label,
  value,
  sub,
}: {
  icon: typeof UserRound;
  label: string;
  value: string;
  sub?: string;
}) {
  return (
    <div className="flex gap-3 border-b pb-4 last:border-0">
      <span className="grid size-9 shrink-0 place-items-center rounded-full bg-blue-50 text-blue-600">
        <Icon className="size-4" />
      </span>
      <div>
        <p className="text-xs text-muted-foreground">{label}</p>
        <p className="mt-1 font-semibold">{value}</p>
        {sub && <p className="text-muted-foreground">{sub}</p>}
      </div>
    </div>
  );
}
