'use client';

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
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { DatePickerInput } from '@/components/ui/date-picker-input';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';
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
              <SelectValue placeholder="Select authorized branch" />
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
          <RequestVehicleLinks sourceType="INTAKE" />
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
        description="The purchase cost is seen only by inventory and managers. Quotations use the selling price."
      >
        <FormDialogField
          label="Purchase cost (₹)"
          optional
          hint="What the dealership paid for this car"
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

function nextStatuses(status: string) {
  const transitions: Record<string, string[]> = {
    INCOMING: ['AVAILABLE', 'HOLD'],
    AVAILABLE: ['HOLD'],
    HOLD: ['AVAILABLE'],
    ALLOCATED: ['READY_FOR_DELIVERY'],
    READY_FOR_DELIVERY: ['DELIVERED'],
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
      <SheetContent side="right" className="w-full max-w-3xl overflow-y-auto p-6 sm:w-[720px]">
        <SheetTitle>Stock unit detail</SheetTitle>
        <SheetDescription className="mt-1">
          Physical identity, allocation state and append-only movement history.
        </SheetDescription>
        {detail.isPending && <p className="mt-8 text-sm text-muted-foreground">Loading unit…</p>}
        {detail.isError && (
          <Alert variant="destructive" className="mt-6">
            <TriangleAlert className="size-4" />
            <div>
              <AlertTitle>Stock unit unavailable</AlertTitle>
              <AlertDescription>
                The unit may be outside your authorized branch scope.
              </AlertDescription>
            </div>
          </Alert>
        )}
        {data && (
          <div className="mt-6 space-y-6">
            <div className="flex flex-wrap items-start justify-between gap-4 border-b pb-5">
              <div className="flex items-start gap-3.5">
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
                <div>
                  <p className="text-lg font-semibold">{data.vin}</p>
                  <p className="mt-0.5 text-sm text-muted-foreground">
                    {data.brand_name} {data.model_name} · {data.variant_name}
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
              <StatusBadge value={data.status} />
            </div>
            <div className="grid gap-4 text-sm sm:grid-cols-2">
              <div>
                <span className="text-muted-foreground">Chassis:</span> {data.chassis_number}
              </div>
              <div>
                <span className="text-muted-foreground">Engine:</span> {data.engine_number ?? '—'}
              </div>
              <div>
                <span className="text-muted-foreground">Colour:</span> {data.color ?? '—'}
              </div>
              <div>
                <span className="text-muted-foreground">Branch:</span> {data.branch_name}
              </div>
              <div>
                <span className="text-muted-foreground">Yard:</span> {data.yard_location ?? '—'}
              </div>
              <div>
                <span className="text-muted-foreground">Key:</span> {data.key_location ?? '—'}
              </div>
              <div>
                <span className="text-muted-foreground">Selling price:</span>{' '}
                {data.selling_price != null ? rupees(data.selling_price) : 'Not set'}
              </div>
              {data.can_see_cost ? (
                <div>
                  <span className="text-muted-foreground">Purchase cost:</span>{' '}
                  {data.purchase_cost != null ? rupees(data.purchase_cost) : 'Not recorded'}
                </div>
              ) : null}
              {data.booking_price != null ? (
                <div>
                  <span className="text-muted-foreground">Booking price:</span>{' '}
                  {rupees(data.booking_price)}
                </div>
              ) : null}
              {data.can_see_margin && data.booking_price != null && data.purchase_cost != null ? (
                <div>
                  <span className="text-muted-foreground">Margin:</span>{' '}
                  <span
                    className={
                      data.booking_price - data.purchase_cost >= 0
                        ? 'font-medium text-emerald-700'
                        : 'font-medium text-rose-700'
                    }
                  >
                    {rupees(data.booking_price - data.purchase_cost)}
                  </span>
                </div>
              ) : null}
            </div>

            {permissions.canUpdate && data.status !== 'DELIVERED' ? (
              <PriceAndPlaceCard data={data} onSaved={afterMutation} />
            ) : null}

            {permissions.canUpdate && data.status !== 'DELIVERED' && (
              <Card className="shadow-none">
                <CardHeader>
                  <CardTitle className="text-base">Edit permitted details</CardTitle>
                  <CardDescription>VIN and chassis remain immutable identifiers.</CardDescription>
                </CardHeader>
                <CardContent>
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
                      <Input
                        name="engineNumber"
                        maxLength={32}
                        defaultValue={data.engine_number ?? ''}
                        placeholder="Engine number"
                      />
                      <VehicleColourInput
                        defaultValue={data.color ?? ''}
                        sourceType="STOCK_UNIT"
                        sourceId={data.id}
                      />
                      <div className="grid grid-cols-[1fr_110px] gap-2">
                        <DatePickerInput
                          name="receivedDate"
                          defaultValue={data.received_at ? data.received_at.slice(0, 10) : ''}
                          placeholder="Received date"
                        />
                        <Input
                          name="receivedTime"
                          type="time"
                          defaultValue={data.received_at ? data.received_at.slice(11, 16) : '09:00'}
                        />
                      </div>
                      <Input
                        name="reason"
                        required
                        minLength={5}
                        maxLength={1000}
                        placeholder="Reason for change"
                      />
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
                </CardContent>
              </Card>
            )}

            {permissions.canUpdate && lifecycleOptions.length > 0 && (
              <Card className="shadow-none">
                <CardHeader>
                  <CardTitle className="text-base">Change lifecycle status</CardTitle>
                </CardHeader>
                <CardContent>
                  <form
                    className="grid gap-3 sm:grid-cols-[1fr_2fr_auto]"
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
                    <Select value={status} onValueChange={setStatus}>
                      <SelectTrigger>
                        <SelectValue placeholder="Next status" />
                      </SelectTrigger>
                      <SelectContent>
                        {lifecycleOptions.map((item) => (
                          <SelectItem key={item} value={item}>
                            {item.replaceAll('_', ' ')}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <Input
                      name="reason"
                      required
                      minLength={5}
                      maxLength={1000}
                      placeholder="Reason"
                    />
                    <Button type="submit" size="sm" disabled={!status || statusMutation.isPending}>
                      Update
                    </Button>
                    {statusMutation.isError && (
                      <div className="sm:col-span-3">
                        <OperationError error={statusMutation.error} />
                      </div>
                    )}
                  </form>
                </CardContent>
              </Card>
            )}

            {permissions.canMove &&
              ['AVAILABLE', 'HOLD'].includes(data.status) &&
              !activeAllocation && (
                <Card className="shadow-none">
                  <CardHeader>
                    <CardTitle className="text-base">Move to another branch</CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-2 text-sm text-muted-foreground">
                    <p>
                      Cars move between branches through Stock Transfer: this branch sends the car,
                      it shows as in transit, and the other branch accepts it on arrival (or rejects
                      it with a reason).
                    </p>
                    <Button asChild size="sm" variant="outline">
                      <a href={transferHref}>
                        <ArrowLeftRight className="size-3.5" /> Open Stock Transfer
                      </a>
                    </Button>
                  </CardContent>
                </Card>
              )}

            {permissions.canAllocate && data.status === 'AVAILABLE' && !activeAllocation && (
              <Card className="shadow-none">
                <CardHeader>
                  <CardTitle className="text-base">Reserve or allocate</CardTitle>
                  <CardDescription>
                    This links stock only; booking lifecycle remains booking-owned.
                  </CardDescription>
                </CardHeader>
                <CardContent>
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
                    <Input
                      value={bookingSearch}
                      onChange={(event) => setBookingSearch(event.target.value)}
                      maxLength={100}
                      placeholder="Search booking or customer…"
                    />
                    <div className="grid gap-3 sm:grid-cols-2">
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
                </CardContent>
              </Card>
            )}

            {permissions.canAllocate &&
              data.status === 'RESERVED' &&
              activeAllocation?.status === 'RESERVED' &&
              activeAllocation.booking_id && (
                <Card className="shadow-none">
                  <CardHeader>
                    <CardTitle className="text-base">Confirm VIN allocation</CardTitle>
                    <CardDescription>
                      {activeAllocation.booking_number ?? 'Linked booking'} is currently reserved.
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    {allocationMutation.isError && (
                      <OperationError error={allocationMutation.error} />
                    )}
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
                  </CardContent>
                </Card>
              )}

            {permissions.canAllocate &&
              activeAllocation &&
              ((activeAllocation.status === 'RESERVED' && data.status === 'RESERVED') ||
                (activeAllocation.status === 'ALLOCATED' &&
                  ['ALLOCATED', 'READY_FOR_DELIVERY'].includes(data.status))) && (
                <Card className="shadow-none">
                  <CardHeader>
                    <CardTitle className="text-base">Release allocation</CardTitle>
                  </CardHeader>
                  <CardContent>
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
                      <Textarea
                        name="reason"
                        required
                        minLength={5}
                        maxLength={1000}
                        rows={2}
                        placeholder="Release reason"
                      />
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
                  </CardContent>
                </Card>
              )}

            <Card className="shadow-none">
              <CardHeader>
                <CardTitle className="text-base">Movement history</CardTitle>
                <CardDescription>Latest 100 append-only events.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {data.movements.length ? (
                  data.movements.map((movement) => (
                    <div key={movement.id} className="rounded-lg border p-3 text-sm">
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
                        <p className="mt-1 text-xs text-muted-foreground">{movement.reason}</p>
                      )}
                    </div>
                  ))
                ) : (
                  <p className="text-sm text-muted-foreground">No movement history is available.</p>
                )}
              </CardContent>
            </Card>
          </div>
        )}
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
    <Card className="shadow-none">
      <CardHeader>
        <CardTitle className="text-base">Price and place</CardTitle>
        <CardDescription>
          Where the car and its key are{data.can_see_cost ? ', and what it cost' : ''}.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="grid gap-3 sm:grid-cols-3"
          onSubmit={(event) => {
            event.preventDefault();
            mutation.mutate();
          }}
        >
          {data.can_see_cost ? (
            <Input
              inputMode="decimal"
              aria-label="Purchase cost"
              placeholder="Purchase cost (₹)"
              value={cost}
              onChange={(event) => setCost(event.target.value.replace(/[^0-9.]/g, ''))}
            />
          ) : null}
          <Input
            aria-label="Yard location"
            placeholder="Yard location"
            maxLength={80}
            value={yard}
            onChange={(event) => setYard(event.target.value)}
          />
          <Input
            aria-label="Key location"
            placeholder="Key location"
            maxLength={80}
            value={key}
            onChange={(event) => setKey(event.target.value)}
          />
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
      </CardContent>
    </Card>
  );
}
