'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ArrowLeftRight } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast';
import { CatalogThumbnail } from '@/components/shared/catalog-thumbnail';
import { resolveEntityImageUrl, useCatalogCoverUrls, useObjectImageUrls } from '@/lib/media-urls';
import { cn } from '@/lib/utils';
import { fallbackVehicleImage } from '@/lib/vehicle-image';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { allocateStockUnit, fetchAllocationCandidates } from './inventory-api';
import {
  inventoryRequestErrorText,
  replaceReasons,
  replaceStockAllocation,
  type ReplaceReason,
} from './inventory-requests-api';
import { InventoryVersionConflictError } from './inventory-query';

const failures: Record<string, string> = {
  TEST_DRIVE_PREVENTS_STOCK_ALLOCATION: 'That car has a test drive booked. Pick another car.',
  STOCK_NOT_AVAILABLE: 'That car is no longer free. Pick another car.',
  BOOKING_NOT_ELIGIBLE_FOR_ALLOCATION:
    'This booking can no longer take a car (cancelled or delivered).',
  STOCK_ALLOCATION_BRANCH_MISMATCH: 'The car is in another branch. Transfer it first.',
  BOOKING_ALLOCATION_BRANCH_MISMATCH: 'The car is in another branch. Transfer it first.',
  INVENTORY_ALLOCATION_DENIED: 'You cannot allocate cars in this branch.',
};

function failureText(error: unknown) {
  if (error instanceof InventoryVersionConflictError)
    return 'Someone changed this car a moment ago. The list was refreshed; pick again.';
  const message = (error as { message?: string } | null)?.message ?? '';
  return failures[message] ?? 'The car could not be allocated. Try again.';
}

/**
 * Allocate a car starting from a waiting booking (AGENTS.md §54.7 §12): the free cars of the
 * booked variant, same branch and colour first, oldest first. Another branch's car is shown
 * but needs a transfer, because an allocation is same-branch only.
 */
export function AllocateForBookingDialog({
  bookingId,
  open,
  onOpenChange,
  transferHref,
  replace,
}: {
  bookingId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  transferHref: string;
  /** Swap the car already allocated to this booking instead of allocating a first one. */
  replace?: { allocationId: string; allocationVersion: number; vin: string } | null;
}) {
  const [reason, setReason] = useState<ReplaceReason>('CUSTOMER_CHANGE');
  const [note, setNote] = useState('');
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<string | null>(null);
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const candidates = useQuery({
    queryKey: ['inventory-allocation-candidates', bookingId],
    queryFn: ({ signal }) => fetchAllocationCandidates(bookingId as string, signal),
    enabled: open && Boolean(bookingId),
    staleTime: 0,
  });
  const allocate = useMutation({
    meta: { toast: false },
    mutationFn: async (): Promise<unknown> => {
      const unit = candidates.data?.candidates.find((candidate) => candidate.id === selected);
      if (!unit || !bookingId) throw new Error('NO_CAR_SELECTED');
      if (replace)
        return replaceStockAllocation({
          allocationId: replace.allocationId,
          allocationVersion: replace.allocationVersion,
          newUnitId: unit.id,
          newUnitVersion: unit.version,
          reason,
          note,
          requestId,
        });
      return allocateStockUnit({
        stockUnitId: unit.id,
        expectedStockVersion: unit.version,
        bookingId,
        allocationStatus: 'ALLOCATED',
        existingAllocationId: null,
        expectedAllocationVersion: null,
        requestId,
      });
    },
    onSuccess: () => {
      const unit = candidates.data?.candidates.find((candidate) => candidate.id === selected);
      toast.add({
        type: 'success',
        title: replace
          ? `${replace.vin} replaced with ${unit?.vin ?? 'the new car'}`
          : `${unit?.vin ?? 'Car'} allocated to ${candidates.data?.booking.booking_number ?? 'the booking'}`,
        description: replace
          ? reason === 'DAMAGED'
            ? `The booking stays Allocated. ${replace.vin} is on hold until it is repaired.`
            : `The booking stays Allocated. ${replace.vin} is back in free stock.`
          : 'The booking is now Allocated; Sales and Delivery see it straight away.',
      });
      setNote('');
      for (const key of [
        'inventory-requests',
        'inventory-insights',
        'inventory-dashboard',
        'inventory-page',
        'inventory-allocation-candidates',
      ])
        void queryClient.invalidateQueries({ queryKey: [key] });
      setSelected(null);
      setRequestId(crypto.randomUUID());
      onOpenChange(false);
    },
    onError: (error) => {
      toast.add({
        type: 'error',
        title: replace ? 'Not replaced' : 'Not allocated',
        description: replace ? inventoryRequestErrorText(error) : failureText(error),
      });
      setRequestId(crypto.randomUUID());
      void candidates.refetch();
    },
  });

  const booking = candidates.data?.booking;
  const list = candidates.data?.candidates ?? [];
  const here = list.filter((candidate) => candidate.same_branch);
  const elsewhere = list.filter((candidate) => !candidate.same_branch);
  const chosen = list.find((candidate) => candidate.id === selected);
  const coverUrls = useCatalogCoverUrls([
    booking?.cover_image_id,
    ...list.map((candidate) => candidate.cover_image_id),
  ]).data;
  const objectUrls = useObjectImageUrls(
    list.map((candidate) => candidate.photo_object_file_id),
  ).data;
  const fallbackImage = fallbackVehicleImage(booking?.vehicle ?? '');
  const bookingImageUrl = booking
    ? resolveEntityImageUrl({
        coverImageId: booking.cover_image_id,
        coverUrls,
        fallback: fallbackImage,
      })
    : null;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!allocate.isPending) {
          setSelected(null);
          onOpenChange(next);
        }
      }}
    >
      <DialogContent size="lg" className="flex max-h-[88dvh] flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="border-b border-slate-100 px-6 py-4">
          <div className="flex items-center gap-3 pr-6">
            {bookingImageUrl ? (
              <CatalogThumbnail
                src={bookingImageUrl}
                alt={booking?.vehicle ?? booking?.booking_number ?? 'Vehicle'}
                size="md"
                className="shrink-0"
              />
            ) : null}
            <div className="min-w-0">
              <DialogTitle className="text-heading">
                {replace ? `Replace ${replace.vin} on ` : 'Pick a car for '}
                {booking?.booking_number ?? 'this booking'}
              </DialogTitle>
              <DialogDescription className="text-xs">
                {booking
                  ? `${booking.customer_name ?? 'Customer'} · ${booking.vehicle ?? 'variant not recorded'}${
                      booking.color ? ` · ${booking.color}` : ' · any colour'
                    } · ${booking.branch_name ?? ''}${
                      booking.expected_delivery_date
                        ? ` · delivery ${booking.expected_delivery_date}`
                        : ''
                    }`
                  : 'Loading the booking…'}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
          {candidates.isPending ? (
            <div className="space-y-2">
              <Skeleton className="h-12" />
              <Skeleton className="h-12" />
            </div>
          ) : candidates.isError ? (
            <Alert variant="destructive">
              <AlertDescription>
                The matching cars could not be loaded. Close and try again.
              </AlertDescription>
            </Alert>
          ) : booking?.has_car && !replace ? (
            <Alert>
              <AlertDescription>
                This booking already has a car. Release it first to change it.
              </AlertDescription>
            </Alert>
          ) : !booking?.variant_id ? (
            <Alert>
              <AlertDescription>
                The booking does not say which variant was bought, so no car can be matched. Ask the
                sales consultant to add the variant and colour to the booking.
              </AlertDescription>
            </Alert>
          ) : (
            <div className="space-y-4">
              <section>
                <p className="mb-2 text-xs font-medium text-muted-foreground">
                  In {booking.branch_name} · {here.length} free · oldest first
                </p>
                {here.length ? (
                  <ul className="space-y-1.5">
                    {here.map((unit) => {
                      const unitImageUrl = resolveEntityImageUrl({
                        objectFileId: unit.photo_object_file_id,
                        coverImageId: unit.cover_image_id ?? booking.cover_image_id,
                        objectUrls,
                        coverUrls,
                        fallback: fallbackImage,
                      });
                      return (
                        <li key={unit.id}>
                          <button
                            type="button"
                            onClick={() => setSelected(unit.id)}
                            className={cn(
                              'flex w-full items-center gap-3 rounded-md border p-2.5 text-left text-sm transition-colors hover:bg-muted/50',
                              selected === unit.id && 'border-primary bg-primary/5',
                            )}
                          >
                            <span
                              className={cn(
                                'size-4 shrink-0 rounded-full border',
                                selected === unit.id && 'border-4 border-primary',
                              )}
                            />
                            <CatalogThumbnail
                              src={unitImageUrl}
                              alt={`${booking.vehicle ?? 'Vehicle'} (${unit.vin})`}
                              size="sm"
                              className="shrink-0"
                            />
                            <span className="min-w-0 flex-1">
                              <span className="block font-mono text-xs">{unit.vin}</span>
                              <span className="text-xs text-muted-foreground">
                                {unit.color ?? 'Colour not recorded'} · {unit.days_in_stock} days in
                                stock
                              </span>
                            </span>
                            {unit.colour_match ? (
                              <Badge variant="success">Matches</Badge>
                            ) : (
                              <Badge variant="warning">Other colour</Badge>
                            )}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
                    No free car of this variant in {booking.branch_name}.
                  </p>
                )}
              </section>
              {elsewhere.length ? (
                <section>
                  <p className="mb-2 text-xs font-medium text-muted-foreground">
                    In other branches · transfer first
                  </p>
                  <ul className="space-y-1.5">
                    {elsewhere.map((unit) => {
                      const unitImageUrl = resolveEntityImageUrl({
                        objectFileId: unit.photo_object_file_id,
                        coverImageId: unit.cover_image_id ?? booking.cover_image_id,
                        objectUrls,
                        coverUrls,
                        fallback: fallbackImage,
                      });
                      return (
                        <li
                          key={unit.id}
                          className="flex items-center gap-3 rounded-md border border-dashed p-2.5 text-sm"
                        >
                          <ArrowLeftRight className="size-4 shrink-0 text-muted-foreground" />
                          <CatalogThumbnail
                            src={unitImageUrl}
                            alt={`${booking.vehicle ?? 'Vehicle'} (${unit.vin})`}
                            size="sm"
                            className="shrink-0"
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block font-mono text-xs">{unit.vin}</span>
                            <span className="text-xs text-muted-foreground">
                              {unit.branch_name} · {unit.color ?? 'colour not recorded'} ·{' '}
                              {unit.days_in_stock} days
                            </span>
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                  <Button asChild variant="link" size="sm" className="px-0">
                    <Link href={transferHref}>Open Stock Transfer</Link>
                  </Button>
                </section>
              ) : null}
              {replace ? (
                <section className="space-y-3 rounded-md border bg-muted/30 p-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="replace-reason">Why is the car being replaced?</Label>
                    <Select
                      value={reason}
                      onValueChange={(value) => setReason(value as ReplaceReason)}
                    >
                      <SelectTrigger id="replace-reason">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {replaceReasons.map(([value, label]) => (
                          <SelectItem key={value} value={value}>
                            {label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="replace-note">
                      Note {reason === 'OTHER' ? '(required)' : '(optional)'}
                    </Label>
                    <Textarea
                      id="replace-note"
                      rows={2}
                      maxLength={300}
                      value={note}
                      onChange={(event) => setNote(event.target.value)}
                      placeholder={
                        reason === 'DAMAGED'
                          ? 'What is wrong with the car?'
                          : 'Anything the team should know'
                      }
                    />
                  </div>
                </section>
              ) : null}
              {chosen && !chosen.colour_match ? (
                <Alert>
                  <AlertTriangle className="size-4" />
                  <AlertDescription>
                    This car is {chosen.color ?? 'another colour'}; the customer booked{' '}
                    {booking.color}. Confirm with the sales consultant before allocating.
                  </AlertDescription>
                </Alert>
              ) : null}
              {allocate.isError ? (
                <Alert variant="destructive">
                  <AlertTriangle className="size-4" />
                  <AlertDescription>
                    {replace
                      ? inventoryRequestErrorText(allocate.error)
                      : failureText(allocate.error)}
                  </AlertDescription>
                </Alert>
              ) : null}
            </div>
          )}
        </div>
        <DialogFooter className="items-center border-t border-slate-100 bg-slate-50 px-6 py-3.5 before:hidden sm:justify-between">
          <span className="text-xs text-muted-foreground">
            {chosen
              ? `${chosen.vin} · ${chosen.color ?? 'Colour not recorded'}`
              : here.length
                ? `${here.length} free in branch`
                : ''}
          </span>
          <div className="flex w-full flex-col-reverse gap-2 sm:w-auto sm:flex-row sm:items-center">
            <Button
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={allocate.isPending}
            >
              Cancel
            </Button>
            <Button
              onClick={() => allocate.mutate()}
              disabled={
                !chosen ||
                allocate.isPending ||
                (Boolean(replace) && reason === 'OTHER' && note.trim().length < 5)
              }
            >
              {allocate.isPending
                ? replace
                  ? 'Replacing…'
                  : 'Allocating…'
                : chosen
                  ? `${replace ? 'Replace with' : 'Allocate'} ${chosen.vin}`
                  : 'Pick a car'}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
