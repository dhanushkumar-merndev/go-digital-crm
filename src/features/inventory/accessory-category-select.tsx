'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { PlusIcon, SendIcon } from 'lucide-react';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toast';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { RequestMasterDataDialog } from '@/features/master-data-requests/request-master-data-dialog';
import { addAccessoryCategory, fetchAccessoryCategories } from './accessories-api';

export const accessoryCategoriesQueryKey = ['accessory-categories'] as const;

/** The dealership's accessory categories, shared by the form, the filters and the labels. */
export function useAccessoryCategories() {
  return useQuery({
    queryKey: accessoryCategoriesQueryKey,
    queryFn: ({ signal }) => fetchAccessoryCategories(signal),
    staleTime: 5 * 60_000,
  });
}

export function useAccessoryCategoryLabel() {
  const categories = useAccessoryCategories();
  return (key: string) =>
    categories.data?.categories.find((category) => category.key === key)?.name ??
    key.charAt(0) + key.slice(1).toLowerCase().replaceAll('_', ' ');
}

const addMessages: Record<string, string> = {
  ACCESSORY_CATEGORY_EXISTS: 'That category already exists. Pick it from the list.',
  ACCESSORY_CATEGORY_NAME_INVALID: 'Use 2 to 40 letters or numbers.',
  ACCESSORIES_PERMISSION_REQUIRED: 'Your role cannot add categories. Send a request instead.',
};

const NEW_CATEGORY = '__new_category__';

/**
 * Category picker with a last option to add one. People who may change the catalogue add the
 * category straight away; everyone else sends a request an approver turns into the category.
 */
export function AccessoryCategorySelect({
  value,
  onChange,
  id,
}: {
  value: string;
  onChange: (key: string) => void;
  id?: string;
}) {
  const client = useQueryClient();
  const categories = useAccessoryCategories();
  const [adding, setAdding] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const [name, setName] = useState('');
  const canAdd = categories.data?.can_add ?? false;

  const add = useMutation({
    mutationFn: () => addAccessoryCategory(name.trim()),
    onSuccess: async (category) => {
      await client.invalidateQueries({ queryKey: accessoryCategoriesQueryKey });
      onChange(category.key);
      toast.add({ type: 'success', title: `Category “${category.name}” added` });
      setAdding(false);
      setName('');
    },
  });
  const addError = add.error instanceof Error ? add.error.message : '';
  const addErrorText = addError
    ? (Object.entries(addMessages).find(([code]) => addError.includes(code))?.[1] ??
      'Could not add the category. Try again.')
    : null;

  return (
    <>
      <Select
        value={value}
        onValueChange={(next) => {
          if (next !== NEW_CATEGORY) return onChange(next);
          if (canAdd) setAdding(true);
          else setRequesting(true);
        }}
      >
        <SelectTrigger id={id} className="w-full bg-white">
          <SelectValue placeholder={categories.isPending ? 'Loading categories…' : 'Pick'} />
        </SelectTrigger>
        <SelectContent>
          {(categories.data?.categories ?? []).map((category) => (
            <SelectItem key={category.key} value={category.key}>
              {category.name}
            </SelectItem>
          ))}
          {categories.data ? (
            <>
              <div role="separator" className="-mx-1 my-1 h-px bg-border" />
              <SelectItem value={NEW_CATEGORY} className="font-medium text-primary">
                {canAdd ? (
                  <PlusIcon className="size-3.5" aria-hidden />
                ) : (
                  <SendIcon className="size-3.5" aria-hidden />
                )}
                {canAdd ? 'New category' : 'Request a category'}
              </SelectItem>
            </>
          ) : null}
        </SelectContent>
      </Select>

      <FormDialog
        open={adding}
        onOpenChange={(open) => {
          setAdding(open);
          if (!open) {
            setName('');
            add.reset();
          }
        }}
        title="New accessory category"
        description="It appears in the catalogue, the filters and branch stock straight away."
        submitLabel="Add category"
        pending={add.isPending}
        pendingLabel="Adding…"
        submitDisabled={name.trim().length < 2}
        onSubmit={(event) => {
          event.preventDefault();
          add.mutate();
        }}
        error={addErrorText}
      >
        <FormDialogSection title="Category">
          <FormDialogField label="Name" required className="sm:col-span-2">
            <Input
              autoFocus
              maxLength={40}
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="e.g. Lighting"
            />
          </FormDialogField>
        </FormDialogSection>
      </FormDialog>

      {requesting ? (
        <RequestMasterDataDialog
          kind="CATEGORY"
          sourceType="OTHER"
          onClose={() => setRequesting(false)}
        />
      ) : null}
    </>
  );
}
