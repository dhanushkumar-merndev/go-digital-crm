'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, CircleDashed } from 'lucide-react';
import { toast } from '@/components/ui/toast';
import { cn } from '@/lib/utils';
import {
  deliveryErrorText,
  isDeliveryConflict,
  readinessShort,
  type ReadinessKey,
  type ReadinessLine,
} from './delivery-api';

// Layout helpers are the same as Finance's; dates and numbers too.
export {
  dateOnly,
  dateTime,
  InfoItem,
  inputValue,
  numberOrNull,
  SectionCard,
  todayIso,
} from '@/features/finance/finance-case-shared';
export { formatRegistration } from '@/features/rto/rto-case-shared';

/** Every Delivery query family a case change can move. */
export const deliveryQueryFamilies = [
  'delivery-case',
  'delivery-cases',
  'delivery-dashboard',
  'delivery-performance',
  'delivery-planner',
  'delivery-settings',
  'booking-delivery',
  'delivery-feedback',
  'delivery-feedback-workspace',
] as const;

export function useInvalidateDelivery() {
  const queryClient = useQueryClient();
  return () => {
    for (const key of deliveryQueryFamilies)
      void queryClient.invalidateQueries({ queryKey: [key] });
  };
}

/**
 * A case mutation: success toast, refresh of every Delivery view, and on failure the reason in
 * words. A conflict (someone else changed the case, or took the slot) refreshes too.
 */
export function useDeliveryAction<Input, Result>(
  run: (input: Input) => Promise<Result>,
  success: string | ((input: Input, result: Result) => string),
  onSuccess?: (result: Result, input: Input) => void,
) {
  const invalidate = useInvalidateDelivery();
  return useMutation({
    meta: { toast: false },
    mutationFn: run,
    onSuccess: (result, input) => {
      toast.add({
        type: 'success',
        title: typeof success === 'function' ? success(input, result) : success,
      });
      invalidate();
      onSuccess?.(result, input);
    },
    onError: (error) => {
      toast.add({ type: 'error', title: 'Not saved', description: deliveryErrorText(error) });
      if (isDeliveryConflict(error)) invalidate();
    },
  });
}

const eventLabels: Record<string, string> = {
  opened: 'Delivery opened at booking',
  reopened: 'Case reopened',
  cancelled: 'Case cancelled',
  taken: 'Taken',
  released: 'Put back in the queue',
  assigned: 'Assigned',
  priority: 'Priority changed',
  note: 'Note',
  followup_set: 'Follow-up set',
  followup_cleared: 'Follow-up cleared',
  promised_changed: 'Promised date changed',
  car_allocated: 'Car allocated by Inventory',
  car_released: 'Car released by Inventory',
  pdi_started: 'PDI started',
  pdi_saved: 'PDI saved',
  pdi_passed: 'PDI passed',
  pdi_reopened: 'PDI reopened',
  checklist: 'Checklist updated',
  ready: 'Marked ready for delivery',
  not_ready: 'Taken back from ready',
  slot_booked: 'Delivery slot booked',
  slot_moved: 'Delivery slot moved',
  slot_cancelled: 'Delivery slot cancelled',
  customer_informed: 'Customer told the slot',
  payment_override: 'Allowed before full payment',
  payment_override_removed: 'Payment override removed',
  delivered: 'Car delivered',
  booking_cancelled: 'Booking cancelled',
  booking_reactivated: 'Booking active again',
  demo_seed: 'Demo data',
};

export function deliveryEventLabel(event: string) {
  return eventLabels[event] ?? event.replaceAll('_', ' ');
}

/** Small chips for the readiness lines; red ones first so the blocker is read first. */
export function ReadinessChips({
  lines,
  compact = false,
}: {
  lines: ReadinessLine[];
  compact?: boolean;
}) {
  const ordered = [...lines].sort((a, b) => Number(a.ok) - Number(b.ok));
  const shown = compact ? ordered.filter((line) => !line.ok).slice(0, 3) : ordered;
  const hidden = compact ? ordered.filter((line) => !line.ok).length - shown.length : 0;
  if (compact && shown.length === 0)
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700">
        <CheckCircle2 className="size-3.5" />
        All clear
      </span>
    );
  return (
    <span className="flex flex-wrap gap-1">
      {shown.map((line) => (
        <span
          key={line.key}
          title={line.detail ? `${line.label}: ${line.detail}` : line.label}
          className={cn(
            'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium',
            line.ok ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700',
          )}
        >
          {line.ok ? <CheckCircle2 className="size-3" /> : <CircleDashed className="size-3" />}
          {readinessShort[line.key as ReadinessKey] ?? line.label}
        </span>
      ))}
      {hidden > 0 ? (
        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-600">
          +{hidden}
        </span>
      ) : null}
    </span>
  );
}

/** Slot time as people read it: "Fri 19 Dec, 11:00". */
export function slotLabel(value: string | null | undefined) {
  if (!value) return '—';
  return new Date(value).toLocaleString('en-IN', {
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function shortDate(value: string | null | undefined) {
  if (!value) return '—';
  return new Date(value).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
}
