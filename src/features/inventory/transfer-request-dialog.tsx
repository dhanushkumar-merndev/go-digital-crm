'use client';

import { useState } from 'react';
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { ArrowRight, Building2, CheckCircle2, Search } from 'lucide-react';
import { CatalogThumbnail } from '@/components/shared/catalog-thumbnail';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { Badge } from '@/components/ui/badge';
import { DatePickerInput } from '@/components/ui/date-picker-input';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import { resolveEntityImageUrl, useCatalogCoverUrls, useObjectImageUrls } from '@/lib/media-urls';
import { cn } from '@/lib/utils';
import { fallbackVehicleImage } from '@/lib/vehicle-image';
import type { InventoryBranch } from './inventory-api';
import {
  createStockTransfer,
  fetchTransferOptions,
  type TransferOptionCar,
} from './inventory-transfers-api';

function Chip({
  active,
  label,
  count,
  onClick,
}: {
  active: boolean;
  label: string;
  count: number;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition-colors',
        active
          ? 'border-primary bg-primary text-primary-foreground'
          : 'border-slate-200 bg-white text-foreground hover:bg-slate-50',
      )}
    >
      <span className="max-w-44 truncate">{label}</span>
      <span
        className={cn(
          'rounded-full px-1.5 text-[10px] font-semibold tabular-nums',
          active ? 'bg-white/20' : 'bg-slate-100 text-muted-foreground',
        )}
      >
        {count}
      </span>
    </button>
  );
}

/**
 * Request a car from another branch: see which showrooms hold free cars and how many, narrow
 * by showroom and model, pick a car from photo cards, and send the request with a reason.
 */
export function TransferRequestDialog({
  branches,
  errorText,
  onClose,
  onDone,
}: {
  branches: InventoryBranch[];
  errorText: (error: unknown) => string;
  onClose: () => void;
  onDone: () => void;
}) {
  const [toBranchId, setToBranchId] = useState(branches[0]?.id ?? '');
  const [fromBranchId, setFromBranchId] = useState('');
  const [modelId, setModelId] = useState('');
  const [searchText, setSearchText] = useState('');
  const search = useDebouncedValue(searchText, 300);
  const [picked, setPicked] = useState<TransferOptionCar | null>(null);
  const [reason, setReason] = useState('');
  const [neededBy, setNeededBy] = useState('');

  const options = useQuery({
    queryKey: ['inventory-transfer-options', toBranchId, search, fromBranchId, modelId],
    queryFn: ({ signal }) =>
      fetchTransferOptions({ toBranchId, search, fromBranchId, modelId }, signal),
    enabled: Boolean(toBranchId),
    placeholderData: keepPreviousData,
  });
  const cars = options.data?.cars ?? [];
  const coverUrls = useCatalogCoverUrls(cars.map((car) => car.cover_image_id)).data;
  const objectUrls = useObjectImageUrls(cars.map((car) => car.photo_object_file_id)).data;
  const toBranchName = branches.find((branch) => branch.id === toBranchId)?.name ?? 'your branch';

  const mutation = useMutation({
    mutationFn: () =>
      createStockTransfer({
        stockUnitId: picked?.stock_unit_id ?? '',
        toBranchId,
        origin: 'REQUEST',
        reason,
        neededBy,
      }),
    onSuccess: (result) => {
      toast.add({
        type: 'success',
        title: `Car requested · ${result.transfer_number}`,
        description: `${picked?.branch_name ?? 'The branch holding it'} dispatches it to ${toBranchName}.`,
      });
      onDone();
    },
  });

  const imageFor = (car: TransferOptionCar) =>
    resolveEntityImageUrl({
      objectFileId: car.photo_object_file_id,
      coverImageId: car.cover_image_id,
      objectUrls,
      coverUrls,
      fallback: fallbackVehicleImage(car.model),
    });

  return (
    <FormDialog
      open
      size="xl"
      onOpenChange={(open) => !open && onClose()}
      title="Request a car from another branch"
      description="See which showroom has a free car, pick it, and that branch dispatches it to you."
      submitLabel="Send request"
      pendingLabel="Requesting…"
      pending={mutation.isPending}
      submitDisabled={!picked || !toBranchId || reason.trim().length < 5}
      error={mutation.error ? errorText(mutation.error) : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        mutation.mutate();
      }}
    >
      <FormDialogSection title="Where it should come to" columns={2}>
        <FormDialogField label="Your branch" required>
          <Select
            value={toBranchId}
            onValueChange={(value) => {
              setToBranchId(value);
              setFromBranchId('');
              setPicked(null);
            }}
          >
            <SelectTrigger aria-label="Your branch">
              <SelectValue placeholder="Select branch" />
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
        <FormDialogField label="Needed by" optional>
          <DatePickerInput value={neededBy} onChange={setNeededBy} aria-label="Needed by" />
        </FormDialogField>
      </FormDialogSection>

      <FormDialogSection title="Pick the car">
        <div className="grid gap-3 sm:col-span-2">
          <div className="grid gap-1.5">
            <p className="flex items-center gap-1.5 text-xs font-medium text-label">
              <Building2 className="size-3.5" aria-hidden />
              Showrooms with free cars
            </p>
            <div className="flex flex-wrap gap-1.5">
              <Chip
                active={!fromBranchId}
                label="All showrooms"
                count={
                  options.data?.branches.reduce((sum, branch) => sum + branch.free_cars, 0) ?? 0
                }
                onClick={() => setFromBranchId('')}
              />
              {(options.data?.branches ?? []).map((branch) => (
                <Chip
                  key={branch.id}
                  active={fromBranchId === branch.id}
                  label={branch.name}
                  count={branch.free_cars}
                  onClick={() => setFromBranchId(fromBranchId === branch.id ? '' : branch.id)}
                />
              ))}
            </div>
          </div>
          {(options.data?.models.length ?? 0) > 1 ? (
            <div className="grid gap-1.5">
              <p className="text-xs font-medium text-label">Model</p>
              <div className="flex flex-wrap gap-1.5">
                <Chip
                  active={!modelId}
                  label="All models"
                  count={options.data?.models.reduce((sum, model) => sum + model.free_cars, 0) ?? 0}
                  onClick={() => setModelId('')}
                />
                {(options.data?.models ?? []).map((model) => (
                  <Chip
                    key={model.id}
                    active={modelId === model.id}
                    label={model.name}
                    count={model.free_cars}
                    onClick={() => setModelId(modelId === model.id ? '' : model.id)}
                  />
                ))}
              </div>
            </div>
          ) : null}
          <label className="relative block">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <Input
              value={searchText}
              onChange={(event) => setSearchText(event.target.value)}
              placeholder="Search variant, VIN or colour"
              aria-label="Search free cars"
              className="pl-8"
            />
          </label>

          <div
            className={cn(
              'max-h-[22rem] overflow-y-auto rounded-lg border border-slate-200 bg-slate-50/60 p-2',
              options.isFetching && 'opacity-70',
            )}
          >
            {options.isPending ? (
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {Array.from({ length: 6 }, (_, index) => (
                  <Skeleton key={index} className="h-24 rounded-lg" />
                ))}
              </div>
            ) : cars.length === 0 ? (
              <p className="p-6 text-center text-sm text-muted-foreground">
                {options.data?.total_free === 0
                  ? 'No other showroom has a free car right now.'
                  : 'No free car matches. Clear the showroom, model or search.'}
              </p>
            ) : (
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {cars.map((car) => {
                  const selected = picked?.stock_unit_id === car.stock_unit_id;
                  return (
                    <button
                      key={car.stock_unit_id}
                      type="button"
                      onClick={() => setPicked(car)}
                      aria-pressed={selected}
                      className={cn(
                        'relative flex gap-2.5 rounded-lg border bg-white p-2 text-left transition-colors hover:border-primary/50',
                        selected ? 'border-primary ring-2 ring-primary/20' : 'border-slate-200',
                      )}
                    >
                      <CatalogThumbnail
                        src={imageFor(car)}
                        alt={`${car.vehicle} (${car.vin})`}
                        size="sm"
                        className="shrink-0"
                      />
                      <span className="min-w-0 flex-1 pr-4">
                        <span className="block truncate text-sm font-medium text-heading">
                          {car.model} <span className="font-normal">{car.variant}</span>
                        </span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {car.color ?? 'Colour not recorded'}
                        </span>
                        <span className="block truncate text-[11px] text-muted-foreground">
                          {car.vin}
                        </span>
                        <span className="mt-1 flex flex-wrap items-center gap-1">
                          <Badge variant="secondary" className="max-w-full truncate">
                            {car.branch_name}
                          </Badge>
                          <Badge variant={car.days_in_stock > 90 ? 'warning' : 'outline'}>
                            {car.days_in_stock}d in stock
                          </Badge>
                        </span>
                      </span>
                      {selected ? (
                        <CheckCircle2
                          className="absolute top-1.5 right-1.5 size-4 text-primary"
                          aria-hidden
                        />
                      ) : null}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
          {options.data && options.data.total > cars.length ? (
            <p className="text-[11px] text-muted-foreground">
              Showing the {cars.length} longest in stock of {options.data.total}. Narrow by
              showroom, model or search to see the rest.
            </p>
          ) : null}

          {picked ? (
            <div className="flex flex-wrap items-center gap-3 rounded-lg border border-primary/30 bg-primary/5 p-2.5">
              <CatalogThumbnail src={imageFor(picked)} alt={picked.vehicle} size="sm" />
              <div className="min-w-0 flex-1 text-sm">
                <p className="truncate font-medium text-heading">
                  {picked.vehicle}
                  {picked.color ? ` · ${picked.color}` : ''}
                </p>
                <p className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                  {picked.branch_name}
                  <ArrowRight className="size-3" aria-hidden />
                  {toBranchName}
                  <span>· {picked.vin}</span>
                </p>
              </div>
            </div>
          ) : null}
        </div>
      </FormDialogSection>

      <FormDialogSection title="Why">
        <FormDialogField label="Reason" required hint="At least 5 characters">
          <Textarea
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            placeholder="e.g. Customer booked this colour at our showroom"
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}
