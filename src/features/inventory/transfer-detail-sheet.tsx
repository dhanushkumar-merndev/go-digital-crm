'use client';

import { ArrowRight, CheckCircle2, Circle, Truck, XCircle } from 'lucide-react';
import { CatalogThumbnail } from '@/components/shared/catalog-thumbnail';
import { Badge } from '@/components/ui/badge';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { resolveEntityImageUrl, useCatalogCoverUrls, useObjectImageUrls } from '@/lib/media-urls';
import { cn } from '@/lib/utils';
import { fallbackVehicleImage } from '@/lib/vehicle-image';
import type { TransferRow } from './inventory-transfers-api';

function when(value: string | null | undefined) {
  if (!value) return null;
  return new Intl.DateTimeFormat('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(value));
}

function day(value: string | null | undefined) {
  if (!value) return null;
  return new Intl.DateTimeFormat('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(new Date(`${value.slice(0, 10)}T00:00:00`));
}

type Step = {
  title: string;
  detail: string | null;
  at: string | null;
  state: 'done' | 'current' | 'waiting' | 'stopped';
};

/** The transfer as a timeline: requested, dispatched, then received, rejected or cancelled. */
function steps(row: TransferRow): Step[] {
  const list: Step[] = [
    {
      title: row.origin === 'SEND' ? 'Sent by the branch holding it' : 'Requested',
      detail: [row.requested_by_name, row.needed_by ? `needed by ${day(row.needed_by)}` : null]
        .filter(Boolean)
        .join(' · '),
      at: when(row.requested_at),
      state: 'done',
    },
  ];
  if (row.status === 'CANCELLED') {
    list.push({
      title: 'Cancelled',
      detail: row.closed_reason,
      at: when(row.updated_at),
      state: 'stopped',
    });
    return list;
  }
  list.push({
    title: row.dispatched_at
      ? `Dispatched from ${row.from_branch_name}`
      : 'Waiting to be dispatched',
    detail: row.dispatched_at
      ? [row.dispatched_by_name, row.transporter, row.eta ? `ETA ${day(row.eta)}` : null]
          .filter(Boolean)
          .join(' · ')
      : `${row.from_branch_name} sends it when ready.`,
    at: when(row.dispatched_at),
    state: row.dispatched_at ? 'done' : 'current',
  });
  if (row.status === 'REJECTED') {
    list.push({
      title: `Rejected at ${row.to_branch_name}`,
      detail: [row.received_by_name, row.closed_reason].filter(Boolean).join(' · '),
      at: when(row.received_at ?? row.updated_at),
      state: 'stopped',
    });
    return list;
  }
  list.push({
    title: row.received_at
      ? `Accepted at ${row.to_branch_name}`
      : `Arrives at ${row.to_branch_name}`,
    detail: row.received_at
      ? row.received_by_name
      : row.is_late
        ? 'Late: past the expected arrival date.'
        : row.dispatched_at
          ? 'On the way.'
          : null,
    at: when(row.received_at),
    state: row.received_at ? 'done' : row.dispatched_at ? 'current' : 'waiting',
  });
  return list;
}

export function TransferDetailSheet({
  row,
  statusLabel,
  statusVariant,
  onClose,
}: {
  row: TransferRow;
  statusLabel: Record<TransferRow['status'], string>;
  statusVariant: Record<
    TransferRow['status'],
    'info' | 'warning' | 'success' | 'destructive' | 'secondary'
  >;
  onClose: () => void;
}) {
  const coverUrls = useCatalogCoverUrls([row.cover_image_id]).data;
  const objectUrls = useObjectImageUrls([row.photo_object_file_id]).data;
  const image = resolveEntityImageUrl({
    objectFileId: row.photo_object_file_id,
    coverImageId: row.cover_image_id,
    objectUrls,
    coverUrls,
    fallback: fallbackVehicleImage(row.vehicle),
  });
  return (
    <Sheet open onOpenChange={(open) => (open ? null : onClose())}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-md">
        <SheetHeader>
          <SheetTitle className="flex items-center gap-2">
            {row.transfer_number}
            <Badge variant={statusVariant[row.status]}>{statusLabel[row.status]}</Badge>
          </SheetTitle>
          <SheetDescription>
            {row.origin === 'SEND' ? 'Sent to another branch' : 'Requested from another branch'}
          </SheetDescription>
        </SheetHeader>
        <div className="grid gap-4 px-4 pb-6">
          <div className="flex items-center gap-3 rounded-lg border border-slate-200 p-3">
            <CatalogThumbnail src={image} alt={row.vehicle} size="md" />
            <div className="min-w-0 text-sm">
              <p className="truncate font-medium text-heading">{row.vehicle}</p>
              <p className="truncate text-xs text-muted-foreground">
                {row.color ?? 'Colour not recorded'}
              </p>
              <p className="truncate text-xs text-muted-foreground">{row.vin}</p>
            </div>
          </div>
          <div className="flex items-center gap-2 rounded-lg bg-slate-50 px-3 py-2 text-sm">
            <Truck className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span className="truncate">{row.from_branch_name}</span>
            <ArrowRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="truncate font-medium">{row.to_branch_name}</span>
          </div>
          <div>
            <p className="mb-1 text-xs font-semibold text-foreground">Reason</p>
            <p className="text-sm text-muted-foreground">{row.reason}</p>
          </div>
          <div>
            <p className="mb-2 text-xs font-semibold text-foreground">Timeline</p>
            <ol className="relative grid gap-4 border-l border-slate-200 pl-5">
              {steps(row).map((step) => (
                <li key={step.title} className="relative">
                  <span className="absolute top-0.5 -left-[1.72rem] grid size-4 place-items-center rounded-full bg-white">
                    {step.state === 'done' ? (
                      <CheckCircle2 className="size-4 text-emerald-600" aria-hidden />
                    ) : step.state === 'stopped' ? (
                      <XCircle className="size-4 text-rose-600" aria-hidden />
                    ) : (
                      <Circle
                        className={cn(
                          'size-4',
                          step.state === 'current' ? 'text-primary' : 'text-slate-300',
                        )}
                        aria-hidden
                      />
                    )}
                  </span>
                  <p
                    className={cn(
                      'text-sm font-medium',
                      step.state === 'waiting' ? 'text-muted-foreground' : 'text-heading',
                    )}
                  >
                    {step.title}
                  </p>
                  {step.detail ? (
                    <p className="text-xs text-muted-foreground">{step.detail}</p>
                  ) : null}
                  {step.at ? <p className="text-[11px] text-muted-foreground">{step.at}</p> : null}
                </li>
              ))}
            </ol>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}
