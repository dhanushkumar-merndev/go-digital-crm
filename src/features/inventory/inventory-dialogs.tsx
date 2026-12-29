'use client';

import { humanizeEnum } from '@/lib/format';
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import {
  ArrowLeftRight,
  ImagePlus,
  PackageCheck,
  Pencil,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { usePathname } from 'next/navigation';
import { useRef, useState } from 'react';
import { RecordCustomFields } from '@/features/custom-fields/record-custom-fields';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { CatalogThumbnail } from '@/components/shared/catalog-thumbnail';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { toast } from '@/components/ui/toast';
import {
  imageUploadMessage,
  resolveEntityImageUrl,
  uploadPrivateImage,
  useCatalogCoverUrls,
  useObjectImageUrls,
} from '@/lib/media-urls';
import { fallbackVehicleImage } from '@/lib/vehicle-image';
import { RequestVehicleLinks } from '@/features/master-data-requests/request-vehicle-links';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { DatePickerInput } from '@/components/ui/date-picker-input';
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
import { Textarea } from '@/components/ui/textarea';
import { StatusBadge } from '@/components/shared/status-badge';
import { VehicleColourInput } from '@/components/domain/vehicle-colour-input';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import {
  allocateStockUnit,
  changeStockStatus,
  createStockUnit,
  fetchBookingOptions,
  fetchStockUnitDetail,
  fetchVariantOptions,
  releaseStockAllocation,
  setStockUnitDetails,
  setStockUnitPhoto,
  setVariantSellingPrice,
  updateStockUnit,
  type InventoryBranch,
  type InventoryPermissions,
  type StockUnitDetail,
} from './inventory-api';
import { isInventoryVersionConflict } from './inventory-query';

/** "… (READY_FOR_DELIVERY to DELIVERED)" reads as "… (Ready for delivery to Delivered)". */
function plainMovement(reason: string) {
  return reason.replace(/[A-Z]+(?:_[A-Z]+)*(?= to [A-Z_]+\)$|\)$)/g, (code) => humanizeEnum(code));
}

function combineIsoFromParts(
  dateValue: FormDataEntryValue | null,
  timeValue: FormDataEntryValue | null,
) {
  const day = String(dateValue ?? '').trim();
  if (!day) return null;
  const time = String(timeValue ?? '').trim() || '09:00';
  const parsed = new Date(`${day}T${time}`);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function mutationMessage(error: unknown) {
  const code =
    error && typeof error === 'object' && 'message' in error
      ? String((error as { message?: unknown }).message)
      : '';
  if (code.includes('TEST_DRIVE_PREVENTS_STOCK_ALLOCATION'))
    return 'This vehicle has a scheduled or active test drive. Complete or reassign that drive before allocation.';
  return isInventoryVersionConflict(error)
    ? 'This inventory record changed elsewhere. Reload the detail before trying again.'
    : 'The inventory operation could not be completed. Check the values and your branch scope.';
}

export function StockIntakeDialog({
  organizationId,
  branches,
  open,
  initialReceivedAt,
  onOpenChange,
  onCreated,
}: {
  organizationId: string;
  branches: InventoryBranch[];
  open: boolean;
  initialReceivedAt: string;
  onOpenChange: (open: boolean) => void;
  onCreated: () => void;
}) {
  const workspaceSession = useWorkspaceSession();
  const queryScope = workspaceQueryScope(workspaceSession);
  const [variantSearch, setVariantSearch] = useState('');
  const [variantId, setVariantId] = useState('');
  const [branchId, setBranchId] = useState('');
  const [status, setStatus] = useState<'INCOMING' | 'AVAILABLE'>('AVAILABLE');
  const [purchaseCost, setPurchaseCost] = useState('');
  const [sellingPrice, setSellingPrice] = useState('');
  const [yardLocation, setYardLocation] = useState('');
  const [keyLocation, setKeyLocation] = useState('');
  const isLead = workspaceSession?.roleKey === 'inventory';
  const debouncedVariantSearch = useDebouncedValue(variantSearch, 300);
  const requestId = useRef<string | null>(null);
  const variants = useQuery({
    queryKey: ['inventory-variant-options', organizationId, ...queryScope, debouncedVariantSearch],
    queryFn: ({ signal }) => fetchVariantOptions(debouncedVariantSearch, signal),
    retry: retryRpcRead,
    enabled: open,
    placeholderData: keepPreviousData,
  });
  const selectedVariant = variants.data?.find((variant) => variant.id === variantId);
  const mutation = useMutation({
    mutationFn: async (input: Parameters<typeof createStockUnit>[0]) => {
      const created = await createStockUnit(input);
      // Cost, yard and key are saved on the new car; a missing selling price goes on the variant.
      if (purchaseCost.trim() || yardLocation.trim() || keyLocation.trim())
        await setStockUnitDetails({
          stockUnitId: created.stock_unit_id,
          expectedVersion: created.version,
          purchaseCost: purchaseCost.trim() ? Number(purchaseCost) : null,
          yardLocation,
          keyLocation,
        });
      if (
        isLead &&
        selectedVariant &&
        selectedVariant.ex_showroom_price == null &&
        sellingPrice.trim()
      )
        await setVariantSellingPrice(selectedVariant.id, Number(sellingPrice));
      return created;
    },
    onSuccess: () => {
      requestId.current = null;
      onCreated();
      onOpenChange(false);
    },
  });

  const initialDate = initialReceivedAt.slice(0, 10);
  const initialTime = initialReceivedAt.slice(11, 16) || '09:00';

  const close = (nextOpen: boolean) => {
    if (!nextOpen) {
      mutation.reset();
      requestId.current = null;
      setVariantSearch('');
      setVariantId('');
      setBranchId('');
      setStatus('AVAILABLE');
      setPurchaseCost('');
      setSellingPrice('');
      setYardLocation('');
      setKeyLocation('');
    }
    onOpenChange(nextOpen);
  };

  return (
    <FormDialog
      open={open}
      onOpenChange={close}
      size="xl"
      title="Intake stock unit"
      description="Register one physical vehicle. VIN and chassis identity cannot be silently reused."
      submitLabel="Intake unit"
      pendingLabel="Saving…"
      pending={mutation.isPending}
      submitDisabled={!branchId || !variantId}
      errorTitle={mutation.isError ? 'Stock intake failed' : undefined}
      error={mutation.isError ? mutationMessage(mutation.error) : null}
      onSubmit={(event) => {
        event.preventDefault();
        if (!branchId || !variantId) return;
        const form = new FormData(event.currentTarget);
        requestId.current ??= globalThis.crypto.randomUUID();
        mutation.mutate({
          organizationId,
          branchId,
          variantId,
          vin: String(form.get('vin') ?? ''),
          chassisNumber: String(form.get('chassisNumber') ?? ''),
          engineNumber: String(form.get('engineNumber') ?? '').trim() || null,
          color: String(form.get('color') ?? '').trim() || null,
          status,
          receivedAt: combineIsoFromParts(form.get('receivedDate'), form.get('receivedTime')),
          requestId: requestId.current,
        });
      }}
    >
      <FormDialogSection
        title="Branch & variant"
        description="Assign the receiving showroom and pick the exact catalog variant."
      >
        <FormDialogField label="Branch" required>
          <Select value={branchId} onValueChange={setBranchId}>
            <SelectTrigger className="bg-white">
              <SelectValue placeholder="Choose the branch" />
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
        <FormDialogField label="Intake status" required>
          <Select value={status} onValueChange={(value) => setStatus(value as typeof status)}>
            <SelectTrigger className="bg-white">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="AVAILABLE">Available</SelectItem>
              <SelectItem value="INCOMING">Incoming</SelectItem>
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Find vehicle variant" optional>
          <Input
            value={variantSearch}
            onChange={(event) => setVariantSearch(event.target.value)}
            maxLength={100}
            placeholder="Brand, model or variant…"
          />
        </FormDialogField>
        <FormDialogField label="Variant" required>
          <Select value={variantId} onValueChange={setVariantId}>
            <SelectTrigger className="bg-white">
              <SelectValue
                placeholder={variants.isPending ? 'Loading variants…' : 'Select variant'}
              />
            </SelectTrigger>
            <SelectContent>
              {variants.data?.map((variant) => (
                <SelectItem key={variant.id} value={variant.id}>
                  {variant.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        {/* Outside the label: a click inside a <label> goes to its first control only. */}
        <div className="-mt-1 sm:col-span-2">
          <RequestVehicleLinks sourceType="INTAKE" />
        </div>
      </FormDialogSection>

      <FormDialogSection
        title="Vehicle identity & receipt"
        description="VIN is locked to 17 characters and tracked across allocations and transfers."
      >
        <FormDialogField label="VIN" required>
          <Input
            name="vin"
            required
            minLength={17}
            maxLength={17}
            placeholder="17-character VIN"
            autoCapitalize="characters"
          />
        </FormDialogField>
        <FormDialogField label="Chassis number" required>
          <Input name="chassisNumber" required minLength={6} maxLength={32} />
        </FormDialogField>
        <FormDialogField label="Engine number" optional>
          <Input name="engineNumber" maxLength={32} />
        </FormDialogField>
        <FormDialogField label="Colour" optional>
          <VehicleColourInput />
        </FormDialogField>
        <FormDialogField
          label="Received date"
          optional={status !== 'AVAILABLE'}
          required={status === 'AVAILABLE'}
        >
          <DatePickerInput
            name="receivedDate"
            defaultValue={initialDate}
            clearable={status !== 'AVAILABLE'}
            placeholder="Select date"
          />
        </FormDialogField>
        <FormDialogField label="Received time" optional>
          <Input name="receivedTime" type="time" defaultValue={initialTime} />
        </FormDialogField>
      </FormDialogSection>

      <FormDialogSection
        title="Price and place"
        description="The purchase cost is seen only by inventory and managers; sales managers may see the profit. Quotations use the selling price."
      >
        <FormDialogField
          label="Purchase cost (₹)"
          optional
          hint="What the dealership paid for this car, with GST"
        >
          <Input
            inputMode="decimal"
            value={purchaseCost}
            onChange={(event) => setPurchaseCost(event.target.value.replace(/[^0-9.]/g, ''))}
            placeholder="e.g. 1085000"
          />
        </FormDialogField>
        <FormDialogField
          label="Selling price, ex-showroom (₹)"
          optional
          hint={
            !selectedVariant
              ? 'Pick a variant to see its price'
              : selectedVariant.ex_showroom_price != null
                ? 'From the price list; quotations fill it in'
                : isLead
                  ? 'Not set yet. Set it here once for this variant'
                  : 'Not set yet. Ask the Inventory Manager or admin to set it'
          }
        >
          {selectedVariant?.ex_showroom_price != null ? (
            <Input
              readOnly
              value={`₹ ${selectedVariant.ex_showroom_price.toLocaleString('en-IN')}`}
            />
          ) : (
            <Input
              inputMode="decimal"
              disabled={!selectedVariant || !isLead}
              value={sellingPrice}
              onChange={(event) => setSellingPrice(event.target.value.replace(/[^0-9.]/g, ''))}
              placeholder={selectedVariant ? 'e.g. 1199000' : '—'}
            />
          )}
        </FormDialogField>
        <FormDialogField
          label="Yard location"
          optional
          hint="e.g. Yard B · Bay 12, or Showroom floor"
        >
          <Input
            maxLength={80}
            value={yardLocation}
            onChange={(event) => setYardLocation(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Key location" optional hint="e.g. Key cabinet, hook 34">
          <Input
            maxLength={80}
            value={keyLocation}
            onChange={(event) => setKeyLocation(event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

// Ready for delivery and Delivered are set by the Delivery desk (handover with a gate pass);
// the database refuses them here with USE_DELIVERY_DESK.
function nextStatuses(status: string) {
  const transitions: Record<string, string[]> = {
    INCOMING: ['AVAILABLE', 'HOLD'],
    AVAILABLE: ['HOLD'],
    HOLD: ['AVAILABLE'],
  };
  return transitions[status] ?? [];
}

function OperationError({ error }: { error: unknown }) {
  return <p className="text-sm text-destructive">{mutationMessage(error)}</p>;
}

export function StockUnitDetailSheet({
  stockUnitId,
  permissions,
  onOpenChange,
  onChanged,
}: {
  stockUnitId: string | null;
  /** Kept for callers; moving a car now goes through Stock Transfer. */
  branches?: InventoryBranch[];
  permissions: InventoryPermissions;
  onOpenChange: (open: boolean) => void;
  onChanged: () => void;
}) {
  const transferHref = usePathname().replace(/\/[^/]*$/, '/stock-transfer');
  const workspaceSession = useWorkspaceSession();
  const queryScope = workspaceQueryScope(workspaceSession);
  const detail = useQuery({
    queryKey: ['inventory-unit-detail', stockUnitId, ...queryScope],
    queryFn: ({ signal }) => fetchStockUnitDetail(stockUnitId as string, signal),
    retry: retryRpcRead,
    enabled: Boolean(stockUnitId),
  });
  const [status, setStatus] = useState('');
  const [bookingSearch, setBookingSearch] = useState('');
  const [bookingId, setBookingId] = useState('');
  const [allocationStatus, setAllocationStatus] = useState<'RESERVED' | 'ALLOCATED'>('ALLOCATED');
  const debouncedBookingSearch = useDebouncedValue(bookingSearch, 300);
  const requestIds = useRef<Record<string, string>>({});
  const data = detail.data;
  const lifecycleOptions = data
    ? nextStatuses(data.status).filter(
        (nextStatus) => nextStatus !== 'AVAILABLE' || Boolean(data.received_at),
      )
    : [];
  const activeAllocation = data?.allocations.find((allocation) =>
    ['ACTIVE', 'PENDING', 'SUGGESTED', 'RESERVED', 'ALLOCATED', 'ON_HOLD'].includes(
      allocation.status,
    ),
  );
  const bookings = useQuery({
    queryKey: ['inventory-booking-options', data?.branch_id, ...queryScope, debouncedBookingSearch],
    queryFn: ({ signal }) =>
      fetchBookingOptions(data?.branch_id as string, debouncedBookingSearch, signal),
    retry: retryRpcRead,
    enabled: Boolean(data?.branch_id && permissions.canAllocate && data.status === 'AVAILABLE'),
    placeholderData: keepPreviousData,
  });
  const afterMutation = () => {
    requestIds.current = {};
    onChanged();
    void detail.refetch();
  };
  const updateMutation = useMutation({ mutationFn: updateStockUnit, onSuccess: afterMutation });
  const statusMutation = useMutation({ mutationFn: changeStockStatus, onSuccess: afterMutation });
  const allocationMutation = useMutation({
    mutationFn: allocateStockUnit,
    onSuccess: afterMutation,
  });
  const releaseMutation = useMutation({
    mutationFn: releaseStockAllocation,
    onSuccess: afterMutation,
  });
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const photoMutation = useMutation({
    meta: { toast: false },
    mutationFn: async (file: File | null) => {
      if (!data) return;
      if (!file) {
        await setStockUnitPhoto({
          stockUnitId: data.id,
          expectedVersion: data.version,
          photoObjectFileId: null,
        });
        return;
      }
      const objectFileId = await uploadPrivateImage({
        organizationId: data.organization_id,
        branchId: data.branch_id,
        resourceType: 'stock_unit',
        resourceId: data.id,
        file,
      });
      await setStockUnitPhoto({
        stockUnitId: data.id,
        expectedVersion: data.version,
        photoObjectFileId: objectFileId,
      });
    },
    onSuccess: () => {
      afterMutation();
      toast.add({ type: 'success', title: 'Vehicle photo updated' });
    },
    onError: (err) => {
      toast.add({
        type: 'error',
        title: 'Could not update photo',
        description: imageUploadMessage(err),
      });
    },
  });
  const coverUrls = useCatalogCoverUrls([data?.cover_image_id]).data;
  const objectUrls = useObjectImageUrls([data?.photo_object_file_id]).data;

  const requestId = (key: string) => {
    requestIds.current[key] ??= globalThis.crypto.randomUUID();
    return requestIds.current[key];
  };

  return (
    <Sheet
      open={Boolean(stockUnitId)}
      onOpenChange={(open) => {
        if (!open) {
          requestIds.current = {};
          setStatus('');
          setBookingSearch('');
          setBookingId('');
        }
        onOpenChange(open);
      }}
    >
      <SheetContent side="right" className="flex w-full flex-col gap-0 p-0 sm:max-w-lg">
        <SheetHeader className="border-b p-4 pr-12">
          <div className="flex items-start justify-between gap-2">
            <div>
              <SheetTitle>{data ? data.vin : 'Stock unit detail'}</SheetTitle>
              <SheetDescription>
                {data
                  ? `${data.brand_name} ${data.model_name} · ${data.variant_name} · ${data.branch_name}`
                  : 'Physical identity, allocation state and movement history.'}
              </SheetDescription>
            </div>
            {data ? <StatusBadge value={data.status} /> : null}
          </div>
        </SheetHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
          {detail.isPending && <p className="py-6 text-sm text-muted-foreground">Loading unit…</p>}
          {detail.isError && (
            <Alert variant="destructive">
              <TriangleAlert className="size-4" />
              <div>
                <AlertTitle>This car could not be opened</AlertTitle>
                <AlertDescription>
                  It may have been removed, or it belongs to a showroom you do not have.
                </AlertDescription>
              </div>
            </Alert>
          )}
          {data && (
            <div className="space-y-4">
              <div className="flex items-center gap-3.5 rounded-xl border border-slate-200/80 bg-white p-3.5">
                <CatalogThumbnail
                  src={resolveEntityImageUrl({
                    objectFileId: data.photo_object_file_id,
                    coverImageId: data.cover_image_id,
                    objectUrls,
                    coverUrls,
                    fallback: fallbackVehicleImage(data.model_name),
                  })}
                  alt={`${data.brand_name} ${data.model_name}`}
                  size="lg"
                />
                <div className="min-w-0 flex-1">
                  <p className="truncate font-semibold text-heading">
                    {data.brand_name} {data.model_name} · {data.variant_name}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Chassis {data.chassis_number}
                    {data.color ? ` · ${data.color}` : ''}
                  </p>
                  {permissions.canUpdate && data.status !== 'DELIVERED' ? (
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <input
                        ref={photoInputRef}
                        type="file"
                        accept="image/jpeg,image/png,image/webp"
                        className="sr-only"
                        onChange={(event) => {
                          const file = event.target.files?.[0];
                          event.target.value = '';
                          if (file) photoMutation.mutate(file);
                        }}
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 gap-1 px-2 text-xs"
                        disabled={photoMutation.isPending}
                        onClick={() => photoInputRef.current?.click()}
                      >
                        <ImagePlus className="size-3.5" />
                        {photoMutation.isPending
                          ? 'Uploading…'
                          : data.photo_object_file_id
                            ? 'Replace photo'
                            : 'Upload photo'}
                      </Button>
                      {data.photo_object_file_id ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-destructive"
                          disabled={photoMutation.isPending}
                          onClick={() => photoMutation.mutate(null)}
                        >
                          <Trash2 className="size-3.5" />
                          Remove
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>

              <FormDialogSection title="Vehicle identity" columns={2}>
                <FormDialogField label="Chassis">
                  <span className="text-sm font-normal text-heading">{data.chassis_number}</span>
                </FormDialogField>
                <FormDialogField label="Engine">
                  <span className="text-sm font-normal text-heading">
                    {data.engine_number ?? '—'}
                  </span>
                </FormDialogField>
                <FormDialogField label="Colour">
                  <span className="text-sm font-normal text-heading">{data.color ?? '—'}</span>
                </FormDialogField>
                <FormDialogField label="Branch">
                  <span className="text-sm font-normal text-heading">{data.branch_name}</span>
                </FormDialogField>
                <FormDialogField label="Yard location">
                  <span className="text-sm font-normal text-heading">
                    {data.yard_location ?? '—'}
                  </span>
                </FormDialogField>
                <FormDialogField label="Key location">
                  <span className="text-sm font-normal text-heading">
                    {data.key_location ?? '—'}
                  </span>
                </FormDialogField>
                <FormDialogField label="Selling price">
                  <span className="text-sm font-normal text-heading">
                    {data.selling_price != null ? rupees(data.selling_price) : 'Not set'}
                  </span>
                </FormDialogField>
                {data.can_see_cost ? (
                  <FormDialogField label="Purchase cost">
                    <span className="text-sm font-normal text-heading">
                      {data.purchase_cost != null ? rupees(data.purchase_cost) : 'Not recorded'}
                    </span>
                  </FormDialogField>
                ) : null}
                {data.booking_price != null ? (
                  <FormDialogField label="Booking price">
                    <span className="text-sm font-normal text-heading">
                      {rupees(data.booking_price)}
                    </span>
                  </FormDialogField>
                ) : null}
                {data.can_see_margin && data.booking_price != null && data.purchase_cost != null ? (
                  <FormDialogField label="Margin">
                    <span
                      className={
                        data.booking_price - data.purchase_cost >= 0
                          ? 'text-sm font-medium text-emerald-700'
                          : 'text-sm font-medium text-rose-700'
                      }
                    >
                      {rupees(data.booking_price - data.purchase_cost)}
                    </span>
                  </FormDialogField>
                ) : null}
              </FormDialogSection>

              {permissions.canUpdate && data.status !== 'DELIVERED' ? (
                <PriceAndPlaceCard data={data} onSaved={afterMutation} />
              ) : null}

              <RecordCustomFields type="STOCK_UNIT" recordId={data.id} />

              {permissions.canUpdate && data.status !== 'DELIVERED' && (
                <FormDialogSection
                  title="Edit permitted details"
                  description="The VIN and chassis number cannot be changed."
                  columns={1}
                >
                  <form
                    className="grid gap-3"
                    onSubmit={(event) => {
                      event.preventDefault();
                      const form = new FormData(event.currentTarget);
                      updateMutation.mutate({
                        stockUnitId: data.id,
                        expectedVersion: data.version,
                        engineNumber: String(form.get('engineNumber') ?? '').trim() || null,
                        color: String(form.get('color') ?? '').trim() || null,
                        receivedAt: combineIsoFromParts(
                          form.get('receivedDate'),
                          form.get('receivedTime'),
                        ),
                        reason: String(form.get('reason') ?? ''),
                        requestId: requestId('update'),
                      });
                    }}
                  >
                    <div className="grid gap-3 sm:grid-cols-2">
                      <FormDialogField label="Engine number" optional>
                        <Input
                          name="engineNumber"
                          maxLength={32}
                          defaultValue={data.engine_number ?? ''}
                          placeholder="Enter engine number"
                        />
                      </FormDialogField>
                      <FormDialogField label="Received time" optional>
                        <Input
                          name="receivedTime"
                          type="time"
                          defaultValue={data.received_at ? data.received_at.slice(11, 16) : '09:00'}
                        />
                      </FormDialogField>
                      <FormDialogField label="Received date" optional className="sm:col-span-2">
                        <DatePickerInput
                          name="receivedDate"
                          defaultValue={data.received_at ? data.received_at.slice(0, 10) : ''}
                          placeholder="Select date"
                        />
                      </FormDialogField>
                      <FormDialogField label="Colour" optional className="sm:col-span-2">
                        <VehicleColourInput
                          defaultValue={data.color ?? ''}
                          sourceType="STOCK_UNIT"
                          sourceId={data.id}
                        />
                      </FormDialogField>
                      <FormDialogField label="Reason for change" required className="sm:col-span-2">
                        <Input
                          name="reason"
                          required
                          minLength={5}
                          maxLength={1000}
                          placeholder="Explain why these details are changing"
                        />
                      </FormDialogField>
                    </div>
                    {updateMutation.isError && <OperationError error={updateMutation.error} />}
                    <Button
                      type="submit"
                      size="sm"
                      className="justify-self-start"
                      disabled={updateMutation.isPending}
                    >
                      <Pencil className="size-3.5" />{' '}
                      {updateMutation.isPending ? 'Saving…' : 'Save details'}
                    </Button>
                  </form>
                </FormDialogSection>
              )}

              {permissions.canUpdate && lifecycleOptions.length > 0 && (
                <FormDialogSection title="Change lifecycle status" columns={1}>
                  <form
                    className="grid gap-3"
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (!status) return;
                      const form = new FormData(event.currentTarget);
                      statusMutation.mutate({
                        stockUnitId: data.id,
                        expectedVersion: data.version,
                        status,
                        reason: String(form.get('reason') ?? ''),
                        requestId: requestId('status'),
                      });
                    }}
                  >
                    <div className="grid gap-3 sm:grid-cols-2">
                      <FormDialogField label="Next status" required>
                        <Select value={status} onValueChange={setStatus}>
                          <SelectTrigger>
                            <SelectValue placeholder="Select next status" />
                          </SelectTrigger>
                          <SelectContent>
                            {lifecycleOptions.map((item) => (
                              <SelectItem key={item} value={item}>
                                {item.replaceAll('_', ' ')}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </FormDialogField>
                      <FormDialogField label="Reason" required>
                        <Input
                          name="reason"
                          required
                          minLength={5}
                          maxLength={1000}
                          placeholder="Reason for status change"
                        />
                      </FormDialogField>
                    </div>
                    {statusMutation.isError && <OperationError error={statusMutation.error} />}
                    <Button
                      type="submit"
                      size="sm"
                      className="justify-self-start"
                      disabled={!status || statusMutation.isPending}
                    >
                      Update status
                    </Button>
                  </form>
                </FormDialogSection>
              )}

              {permissions.canMove &&
                ['AVAILABLE', 'HOLD'].includes(data.status) &&
                !activeAllocation && (
                  <FormDialogSection title="Move to another branch" columns={1}>
                    <p className="text-xs text-muted-foreground">
                      Cars move between branches through Stock Transfer: this branch sends the car,
                      it shows as in transit, and the other branch accepts it on arrival (or rejects
                      it with a reason).
                    </p>
                    <div>
                      <Button asChild size="sm" variant="outline">
                        <a href={transferHref}>
                          <ArrowLeftRight className="size-3.5" /> Open Stock Transfer
                        </a>
                      </Button>
                    </div>
                  </FormDialogSection>
                )}

              {permissions.canAllocate && data.status === 'AVAILABLE' && !activeAllocation && (
                <FormDialogSection
                  title="Reserve or allocate"
                  description="This links stock only; booking lifecycle remains booking-owned."
                  columns={1}
                >
                  <form
                    className="grid gap-3"
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (!bookingId) return;
                      allocationMutation.mutate({
                        stockUnitId: data.id,
                        expectedStockVersion: data.version,
                        bookingId,
                        allocationStatus,
                        existingAllocationId: null,
                        expectedAllocationVersion: null,
                        requestId: requestId('allocation'),
                      });
                    }}
                  >
                    <FormDialogField label="Find booking" optional>
                      <Input
                        value={bookingSearch}
                        onChange={(event) => setBookingSearch(event.target.value)}
                        maxLength={100}
                        placeholder="Search booking or customer…"
                      />
                    </FormDialogField>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <FormDialogField label="Booking" required>
                        <Select value={bookingId} onValueChange={setBookingId}>
                          <SelectTrigger>
                            <SelectValue
                              placeholder={
                                bookings.isPending ? 'Loading bookings…' : 'Select booking'
                              }
                            />
                          </SelectTrigger>
                          <SelectContent>
                            {bookings.data?.map((booking) => (
                              <SelectItem key={booking.id} value={booking.id}>
                                {booking.booking_number}
                                {booking.customer_name ? ` · ${booking.customer_name}` : ''}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </FormDialogField>
                      <FormDialogField label="Allocation type" required>
                        <Select
                          value={allocationStatus}
                          onValueChange={(value) =>
                            setAllocationStatus(value as typeof allocationStatus)
                          }
                        >
                          <SelectTrigger>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="RESERVED">Reserve</SelectItem>
                            <SelectItem value="ALLOCATED">Allocate VIN</SelectItem>
                          </SelectContent>
                        </Select>
                      </FormDialogField>
                    </div>
                    {allocationMutation.isError && (
                      <OperationError error={allocationMutation.error} />
                    )}
                    <Button
                      type="submit"
                      size="sm"
                      className="justify-self-start"
                      disabled={!bookingId || allocationMutation.isPending}
                    >
                      <PackageCheck className="size-3.5" />{' '}
                      {allocationStatus === 'RESERVED' ? 'Reserve stock' : 'Allocate stock'}
                    </Button>
                  </form>
                </FormDialogSection>
              )}

              {permissions.canAllocate &&
                data.status === 'RESERVED' &&
                activeAllocation?.status === 'RESERVED' &&
                activeAllocation.booking_id && (
                  <FormDialogSection
                    title="Confirm VIN allocation"
                    description={`${activeAllocation.booking_number ?? 'Linked booking'} is currently reserved.`}
                    columns={1}
                  >
                    {allocationMutation.isError && (
                      <OperationError error={allocationMutation.error} />
                    )}
                    <div>
                      <Button
                        size="sm"
                        disabled={allocationMutation.isPending}
                        onClick={() =>
                          allocationMutation.mutate({
                            stockUnitId: data.id,
                            expectedStockVersion: data.version,
                            bookingId: activeAllocation.booking_id as string,
                            allocationStatus: 'ALLOCATED',
                            existingAllocationId: activeAllocation.id,
                            expectedAllocationVersion: activeAllocation.version,
                            requestId: requestId('allocation-advance'),
                          })
                        }
                      >
                        <PackageCheck className="size-3.5" /> Allocate reserved VIN
                      </Button>
                    </div>
                  </FormDialogSection>
                )}

              {permissions.canAllocate &&
                activeAllocation &&
                ((activeAllocation.status === 'RESERVED' && data.status === 'RESERVED') ||
                  (activeAllocation.status === 'ALLOCATED' &&
                    ['ALLOCATED', 'READY_FOR_DELIVERY'].includes(data.status))) && (
                  <FormDialogSection title="Release allocation" columns={1}>
                    <form
                      className="grid gap-3"
                      onSubmit={(event) => {
                        event.preventDefault();
                        const form = new FormData(event.currentTarget);
                        releaseMutation.mutate({
                          allocationId: activeAllocation.id,
                          expectedAllocationVersion: activeAllocation.version,
                          expectedStockVersion: data.version,
                          reason: String(form.get('reason') ?? ''),
                          requestId: requestId('release'),
                        });
                      }}
                    >
                      <FormDialogField label="Release reason" required>
                        <Textarea
                          name="reason"
                          required
                          minLength={5}
                          maxLength={1000}
                          rows={2}
                          placeholder="Why is this car being released?"
                        />
                      </FormDialogField>
                      {releaseMutation.isError && <OperationError error={releaseMutation.error} />}
                      <Button
                        type="submit"
                        size="sm"
                        variant="outline"
                        className="justify-self-start"
                        disabled={releaseMutation.isPending}
                      >
                        Release to available
                      </Button>
                    </form>
                  </FormDialogSection>
                )}

              <FormDialogSection
                title="Movement history"
                description="Latest 100 append-only events."
                columns={1}
              >
                <div className="space-y-2.5">
                  {data.movements.length ? (
                    data.movements.map((movement) => (
                      <div
                        key={movement.id}
                        className="rounded-lg border border-slate-200/80 bg-white p-3 text-sm"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <StatusBadge value={movement.movement_type} />
                          <span className="text-xs text-muted-foreground">
                            {new Date(movement.moved_at).toLocaleString('en-IN')}
                          </span>
                        </div>
                        <p className="mt-2">
                          {movement.from_branch_name ?? 'External / intake'} →{' '}
                          {movement.to_branch_name ?? data.branch_name}
                        </p>
                        {movement.reason && (
                          <p className="mt-1 text-xs text-muted-foreground">
                            {plainMovement(movement.reason)}
                          </p>
                        )}
                      </div>
                    ))
                  ) : (
                    <p className="text-sm text-muted-foreground">
                      No movement history is available.
                    </p>
                  )}
                </div>
              </FormDialogSection>
            </div>
          )}
        </div>
        <SheetFooter className="flex-row justify-end gap-2 border-t bg-slate-50/60 p-4">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Close
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

function rupees(value: number) {
  return `₹ ${Math.round(value).toLocaleString('en-IN')}`;
}

/** Purchase cost (when allowed), yard and key for one car. */
function PriceAndPlaceCard({ data, onSaved }: { data: StockUnitDetail; onSaved: () => void }) {
  const [cost, setCost] = useState(data.purchase_cost != null ? String(data.purchase_cost) : '');
  const [yard, setYard] = useState(data.yard_location ?? '');
  const [key, setKey] = useState(data.key_location ?? '');
  const mutation = useMutation({
    meta: { toast: false },
    mutationFn: () =>
      setStockUnitDetails({
        stockUnitId: data.id,
        expectedVersion: data.version,
        purchaseCost: data.can_see_cost
          ? cost.trim()
            ? Number(cost)
            : null
          : (data.purchase_cost ?? null),
        yardLocation: yard,
        keyLocation: key,
      }),
    onSuccess: () => {
      toast.add({ type: 'success', title: 'Saved' });
      onSaved();
    },
  });
  return (
    <FormDialogSection
      title="Price and place"
      description={`Where the car and its key are${data.can_see_cost ? ', and what it cost' : ''}.`}
      columns={1}
    >
      <form
        className="grid gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          mutation.mutate();
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          {data.can_see_cost ? (
            <FormDialogField label="Purchase cost (₹)" optional className="sm:col-span-2">
              <Input
                inputMode="decimal"
                aria-label="Purchase cost"
                placeholder="Enter purchase cost in ₹"
                value={cost}
                onChange={(event) => setCost(event.target.value.replace(/[^0-9.]/g, ''))}
              />
            </FormDialogField>
          ) : null}
          <FormDialogField label="Yard location" optional>
            <Input
              aria-label="Yard location"
              placeholder="e.g. Bay 4 / Row B"
              maxLength={80}
              value={yard}
              onChange={(event) => setYard(event.target.value)}
            />
          </FormDialogField>
          <FormDialogField label="Key location" optional>
            <Input
              aria-label="Key location"
              placeholder="e.g. Key board #12"
              maxLength={80}
              value={key}
              onChange={(event) => setKey(event.target.value)}
            />
          </FormDialogField>
        </div>
        {mutation.isError ? <OperationError error={mutation.error} /> : null}
        <Button
          type="submit"
          size="sm"
          className="justify-self-start"
          disabled={mutation.isPending}
        >
          {mutation.isPending ? 'Saving…' : 'Save'}
        </Button>
      </form>
    </FormDialogSection>
  );
}
