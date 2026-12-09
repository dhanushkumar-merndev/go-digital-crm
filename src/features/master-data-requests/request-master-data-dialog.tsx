'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { fetchAccessoryCategories } from '@/features/inventory/accessories-api';
import {
  masterDataErrorText,
  masterDataKindLabels,
  requestMasterData,
  type MasterDataKind,
} from './master-data-requests-api';

/**
 * "Request it": asks an administrator to add a missing colour, model, variant or accessory.
 * The approver creates it with one click; the requester is notified and can pick it.
 */
export function RequestMasterDataDialog({
  kind,
  initialName = '',
  brands,
  models,
  presetModelId,
  listLoading = false,
  sourceType,
  sourceId,
  onClose,
  onRequested,
}: {
  kind: MasterDataKind;
  initialName?: string;
  /** For a model request: the brands to choose from. */
  brands?: { id: string; name: string }[];
  /** For a variant request: the models to choose from. */
  models?: { id: string; name: string }[];
  presetModelId?: string;
  /** The brand or model list is still loading. */
  listLoading?: boolean;
  sourceType?: 'STOCK_UNIT' | 'STOCK_ORDER' | 'IMPORT' | 'INTAKE' | 'OTHER';
  sourceId?: string;
  onClose: () => void;
  onRequested?: () => void;
}) {
  const [name, setName] = useState(initialName);
  const [brandId, setBrandId] = useState(brands?.length === 1 ? (brands[0]?.id ?? '') : '');
  const [modelId, setModelId] = useState(presetModelId ?? '');
  const [partNumber, setPartNumber] = useState('');
  const [category, setCategory] = useState('');
  const [price, setPrice] = useState('');
  const [note, setNote] = useState('');
  const [brandName, setBrandName] = useState('');
  const [modelName, setModelName] = useState('');
  const [variantName, setVariantName] = useState('');
  const [colorName, setColorName] = useState('');
  const label = masterDataKindLabels[kind].toLowerCase();
  const accessoryCategories = useQuery({
    queryKey: ['accessory-categories'],
    queryFn: ({ signal }) => fetchAccessoryCategories(signal),
    enabled: kind === 'ACCESSORY',
    staleTime: 5 * 60_000,
  });
  const mutation = useMutation({
    mutationFn: () =>
      requestMasterData({
        kind,
        values:
          kind === 'VEHICLE'
            ? {
                brand: brandName.trim(),
                model: modelName.trim(),
                variant: variantName.trim(),
                color: colorName.trim() || undefined,
              }
            : {
                name: name.trim(),
                ...(kind === 'MODEL' ? { brand_id: brandId } : {}),
                ...(kind === 'VARIANT' ? { model_id: modelId } : {}),
                ...(kind === 'ACCESSORY'
                  ? { part_number: partNumber.trim(), category, price: Number(price) }
                  : {}),
              },
        note,
        sourceType,
        sourceId,
      }),
    onSuccess: (result) => {
      toast.add({
        type: 'success',
        title: result.already_requested
          ? `Someone already asked for this ${label}`
          : `${masterDataKindLabels[kind]} requested`,
        description: 'An administrator approves it. You get a notification when it is added.',
      });
      onRequested?.();
      onClose();
    },
  });
  const ready =
    kind === 'VEHICLE'
      ? brandName.trim().length >= 2 &&
        modelName.trim().length >= 1 &&
        variantName.trim().length >= 1
      : name.trim().length >= 2 &&
        (kind !== 'MODEL' || brandId) &&
        (kind !== 'VARIANT' || modelId) &&
        (kind !== 'ACCESSORY' ||
          (partNumber.trim().length >= 2 && category && price !== '' && Number(price) >= 0));
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={kind === 'VEHICLE' ? 'Request a new vehicle' : `Request a new ${label}`}
      description={
        kind === 'VEHICLE'
          ? 'A brand, model or variant that is not in the list yet. An administrator approves it once and every missing part is added.'
          : 'It is not in the list yet. Ask an administrator to add it; this takes one click on their side.'
      }
      size="md"
      submitLabel="Send request"
      pendingLabel="Sending…"
      pending={mutation.isPending}
      submitDisabled={!ready}
      error={mutation.error ? masterDataErrorText(mutation.error) : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        mutation.mutate();
      }}
    >
      <FormDialogSection title={kind === 'VEHICLE' ? 'The vehicle' : `The ${label}`}>
        {kind === 'MODEL' && brands ? (
          <FormDialogField label="Brand" required>
            <Select value={brandId} onValueChange={setBrandId}>
              <SelectTrigger className="w-full">
                <SelectValue placeholder={listLoading ? 'Loading brands…' : 'Pick the brand'} />
              </SelectTrigger>
              <SelectContent>
                {brands.map((brand) => (
                  <SelectItem key={brand.id} value={brand.id}>
                    {brand.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FormDialogField>
        ) : null}
        {kind === 'VARIANT' && models ? (
          <FormDialogField label="Model" required>
            <Select value={modelId} onValueChange={setModelId}>
              <SelectTrigger className="w-full">
                <SelectValue placeholder={listLoading ? 'Loading models…' : 'Pick the model'} />
              </SelectTrigger>
              <SelectContent>
                {models.map((model) => (
                  <SelectItem key={model.id} value={model.id}>
                    {model.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FormDialogField>
        ) : null}
        {kind === 'VEHICLE' ? (
          <>
            <FormDialogField label="Brand" required>
              <Input
                value={brandName}
                maxLength={60}
                onChange={(event) => setBrandName(event.target.value)}
                placeholder="e.g. Maruti Suzuki"
              />
            </FormDialogField>
            <FormDialogField label="Model" required>
              <Input
                value={modelName}
                maxLength={60}
                onChange={(event) => setModelName(event.target.value)}
                placeholder="e.g. Swift"
              />
            </FormDialogField>
            <FormDialogField label="Variant" required>
              <Input
                value={variantName}
                maxLength={80}
                onChange={(event) => setVariantName(event.target.value)}
                placeholder="e.g. ZXi Plus"
              />
            </FormDialogField>
            <FormDialogField label="Colour" optional>
              <Input
                value={colorName}
                maxLength={80}
                onChange={(event) => setColorName(event.target.value)}
                placeholder="e.g. Pearl Arctic White"
              />
            </FormDialogField>
          </>
        ) : null}
        {kind === 'VEHICLE' ? null : (
          <FormDialogField
            label="Name"
            required
            className={
              kind === 'COLOUR' || kind === 'ACCESSORY' || kind === 'CATEGORY'
                ? 'sm:col-span-2'
                : undefined
            }
          >
            <Input
              value={name}
              maxLength={80}
              onChange={(event) => setName(event.target.value)}
              placeholder={
                kind === 'COLOUR'
                  ? 'e.g. Cosmic Gold'
                  : kind === 'VARIANT'
                    ? 'e.g. Creative+ S DCA'
                    : kind === 'MODEL'
                      ? 'e.g. Harrier EV'
                      : kind === 'CATEGORY'
                        ? 'e.g. Lighting'
                        : 'e.g. 3D floor mats'
              }
            />
          </FormDialogField>
        )}
        {kind === 'ACCESSORY' ? (
          <>
            <FormDialogField label="Part number" required>
              <Input value={partNumber} onChange={(event) => setPartNumber(event.target.value)} />
            </FormDialogField>
            <FormDialogField label="Category" required>
              <Select value={category} onValueChange={setCategory}>
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="Pick a category" />
                </SelectTrigger>
                <SelectContent>
                  {(accessoryCategories.data?.categories ?? []).map((option) => (
                    <SelectItem key={option.key} value={option.key}>
                      {option.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormDialogField>
            <FormDialogField label="Price (₹)" required>
              <Input
                inputMode="decimal"
                value={price}
                onChange={(event) => setPrice(event.target.value.replace(/[^0-9.]/g, ''))}
              />
            </FormDialogField>
          </>
        ) : null}
        <FormDialogField label="Why" optional className="sm:col-span-2">
          <Textarea
            rows={2}
            maxLength={500}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="e.g. New colour launched this month; a customer booked it"
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}
