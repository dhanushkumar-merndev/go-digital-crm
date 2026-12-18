'use client';

import { useQuery } from '@tanstack/react-query';
import { Minus, PackagePlus, Plus, Search, Trash2 } from 'lucide-react';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { FormDialog, FormDialogSection } from '@/components/shared/form-dialog';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { fetchAccessoryPicker, rupees } from './accessories-api';

/** One Accessories line on a quotation: a catalogue item or a pack for the model. */
export type PickedAccessory = {
  kind: 'item' | 'pack';
  id: string;
  name: string;
  quantity: number;
  unitPrice: number;
  /** Free at this showroom today: the customer pays nothing; the server decides on save. */
  free?: boolean;
  freeUntil?: string | null;
};

/** What the customer pays for the picked lines; free items count as nothing. */
export function pickedAccessoriesTotal(lines: PickedAccessory[]) {
  return lines.reduce((sum, line) => sum + (line.free ? 0 : line.quantity * line.unitPrice), 0);
}

export function freeUntilText(freeUntil: string | null | undefined) {
  if (!freeUntil) return 'Free';
  return `Free till ${new Date(`${freeUntil}T00:00:00`).toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
  })}`;
}

function FreeBadge({ freeUntil }: { freeUntil?: string | null }) {
  return (
    <Badge variant="success" className="ml-2 align-middle text-[10px]">
      {freeUntilText(freeUntil)}
    </Badge>
  );
}

/**
 * The Sales Consultant's accessories picker on the quotation (owner plan 2026-12-17). Packs for
 * the chosen model come first, then single items that fit it. Prices are the catalogue's; a
 * discount goes on the quotation's discount lines. Booking hands the picks to the Accessories desk.
 */
export function AccessoryPickerDialog({
  open,
  onOpenChange,
  model,
  branchId,
  value,
  onChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  model: string;
  branchId: string;
  value: PickedAccessory[];
  onChange: (lines: PickedAccessory[]) => void;
}) {
  const session = useWorkspaceSession();
  const [lines, setLines] = useState<PickedAccessory[]>(value);
  const [search, setSearch] = useState('');
  const debounced = useDebouncedValue(search, 300);
  const picker = useQuery({
    queryKey: [
      'accessories',
      'picker',
      ...workspaceQueryScope(session),
      model,
      branchId,
      debounced,
    ],
    queryFn: ({ signal }) =>
      fetchAccessoryPicker(
        { model: model || null, modelId: null, branchId: branchId || null, search: debounced },
        signal,
      ),
    enabled: open,
    retry: retryRpcRead,
  });
  const add = (line: Omit<PickedAccessory, 'quantity'>) =>
    setLines((current) => {
      const found = current.find((row) => row.kind === line.kind && row.id === line.id);
      if (found)
        return current.map((row) =>
          row === found ? { ...row, quantity: Math.min(99, row.quantity + 1) } : row,
        );
      if (current.length >= 30) return current;
      return [...current, { ...line, quantity: 1 }];
    });
  const setQuantity = (line: PickedAccessory, quantity: number) =>
    setLines((current) =>
      quantity < 1
        ? current.filter((row) => row !== line)
        : current.map((row) => (row === line ? { ...row, quantity: Math.min(99, quantity) } : row)),
    );
  const total = pickedAccessoriesTotal(lines);
  const data = picker.data;
  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Accessories"
      description={
        model
          ? `Packs and items that fit the ${model}. The Accessories desk fits them after booking.`
          : 'Choose the model first to see its packs.'
      }
      size="xl"
      submitLabel={lines.length ? `Use ${lines.length} · ${rupees(total)}` : 'Use none'}
      onSubmit={() => {
        onChange(lines);
        onOpenChange(false);
      }}
    >
      <FormDialogSection title={`Picked (${lines.length})`} columns={1}>
        {lines.length === 0 ? (
          <p className="text-xs text-muted-foreground">Nothing picked yet.</p>
        ) : (
          <div className="divide-y rounded-md border">
            {lines.map((line) => (
              <div key={`${line.kind}:${line.id}`} className="flex items-center gap-3 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-heading">
                    {line.name}
                    {line.free ? <FreeBadge freeUntil={line.freeUntil} /> : null}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {line.kind === 'pack' ? 'Pack' : 'Item'} · {rupees(line.unitPrice)} each
                  </p>
                </div>
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    className="size-7"
                    aria-label={`One less ${line.name}`}
                    onClick={() => setQuantity(line, line.quantity - 1)}
                  >
                    {line.quantity === 1 ? (
                      <Trash2 className="size-3" />
                    ) : (
                      <Minus className="size-3" />
                    )}
                  </Button>
                  <span className="w-6 text-center text-sm tabular-nums">{line.quantity}</span>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    className="size-7"
                    aria-label={`One more ${line.name}`}
                    disabled={line.quantity >= 99}
                    onClick={() => setQuantity(line, line.quantity + 1)}
                  >
                    <Plus className="size-3" />
                  </Button>
                </div>
                <span className="w-24 text-right text-sm font-medium tabular-nums">
                  {line.free ? (
                    <>
                      <span className="mr-1 text-xs text-muted-foreground line-through">
                        {rupees(line.quantity * line.unitPrice)}
                      </span>
                      {rupees(0)}
                    </>
                  ) : (
                    rupees(line.quantity * line.unitPrice)
                  )}
                </span>
              </div>
            ))}
          </div>
        )}
      </FormDialogSection>

      {picker.isPending ? (
        <Skeleton className="h-48 rounded-lg" />
      ) : picker.isError || !data ? (
        <ErrorState
          title="Accessories could not be loaded"
          reference="GDM-QUOTATION-ACCESSORIES"
          onRetry={() => void picker.refetch()}
          retrying={picker.isFetching}
        />
      ) : (
        <>
          {data.packs.length > 0 ? (
            <FormDialogSection title={`Packs for the ${data.model_name ?? model}`} columns={2}>
              {data.packs.map((pack) => (
                <div key={pack.id} className="flex flex-col gap-2 rounded-lg border p-3">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="text-sm font-semibold text-heading">{pack.name}</p>
                      <p className="text-xs text-muted-foreground">
                        {pack.items.length} items
                        {pack.mrp_total > pack.price
                          ? ` · saves ${rupees(pack.mrp_total - pack.price)}`
                          : ''}
                      </p>
                    </div>
                    <span className="text-sm font-semibold tabular-nums">{rupees(pack.price)}</span>
                  </div>
                  <p className="line-clamp-2 text-[11px] text-muted-foreground">
                    {pack.items
                      .map((item) =>
                        item.quantity > 1 ? `${item.name} ×${item.quantity}` : item.name,
                      )
                      .join(', ')}
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="self-start"
                    onClick={() =>
                      add({ kind: 'pack', id: pack.id, name: pack.name, unitPrice: pack.price })
                    }
                  >
                    <PackagePlus className="size-3.5" />
                    Add pack
                  </Button>
                </div>
              ))}
            </FormDialogSection>
          ) : null}
          <FormDialogSection title="Single items" columns={1}>
            <div className="relative">
              <Search className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="pl-8"
                placeholder="Search name or part number"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
            {data.items.length === 0 ? (
              <EmptyState bare title="No accessory matches" />
            ) : (
              <div className="max-h-72 divide-y overflow-y-auto rounded-md border">
                {data.items.map((item) => (
                  <div key={item.id} className="flex items-center gap-3 px-3 py-2">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-heading">
                        {item.name}
                        {item.oem ? (
                          <Badge variant="secondary" className="ml-2 align-middle text-[10px]">
                            Genuine
                          </Badge>
                        ) : null}
                        {item.free?.free ? <FreeBadge freeUntil={item.free.free_until} /> : null}
                      </p>
                      <p className="text-[11px] text-muted-foreground">
                        {item.part_number} ·{' '}
                        {item.available > 0 ? `${item.available} in stock` : 'To order'}
                      </p>
                    </div>
                    <span
                      className={
                        item.free?.free
                          ? 'text-sm text-muted-foreground line-through tabular-nums'
                          : 'text-sm tabular-nums'
                      }
                    >
                      {rupees(item.price)}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      aria-label={`Add ${item.name}`}
                      onClick={() =>
                        add({
                          kind: 'item',
                          id: item.id,
                          name: item.name,
                          unitPrice: item.price,
                          free: item.free?.free ?? false,
                          freeUntil: item.free?.free_until ?? null,
                        })
                      }
                    >
                      <Plus className="size-3.5" />
                      Add
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </FormDialogSection>
        </>
      )}
    </FormDialog>
  );
}
