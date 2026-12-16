'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Badge } from '@/components/ui/badge';
import { toast } from '@/components/ui/toast';
import {
  caseStatusLabels,
  caseStatusVariant,
  exchangeErrorText,
  isExchangeConflict,
  type ExchangeCaseStatus,
} from './exchange-api';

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

/** Every Exchange query family a case change can move (the Delivery card reads the credit too). */
export const exchangeQueryFamilies = [
  'exchange-case',
  'exchange-cases',
  'exchange-dashboard',
  'exchange-performance',
  'exchange-evaluations',
  'exchange-settings',
  'sales-exchange',
  'booking-exchange',
  'lead-exchange-value',
  'customer-operational-cases',
  'delivery-case',
  'delivery-cases',
  'booking-payments',
] as const;

export function useInvalidateExchange() {
  const queryClient = useQueryClient();
  return () => {
    for (const key of exchangeQueryFamilies)
      void queryClient.invalidateQueries({ queryKey: [key] });
  };
}

/**
 * A case mutation: success toast, refresh of every Exchange view, and on failure the reason in
 * words (with the missing papers listed). A conflict refreshes too.
 */
export function useExchangeAction<Input, Result>(
  run: (input: Input) => Promise<Result>,
  success: string | ((input: Input, result: Result) => string),
  onSuccess?: (result: Result, input: Input) => void,
) {
  const invalidate = useInvalidateExchange();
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
      const detail = (error as { details?: string | null } | null)?.details;
      toast.add({
        type: 'error',
        title: 'Not saved',
        description: detail ? `${exchangeErrorText(error)} ${detail}.` : exchangeErrorText(error),
      });
      if (isExchangeConflict(error)) invalidate();
    },
  });
}

export function ExchangeStatusBadge({ status }: { status: ExchangeCaseStatus }) {
  return (
    <Badge variant={caseStatusVariant[status]} className="rounded px-2 py-0 text-[11px]">
      {caseStatusLabels[status]}
    </Badge>
  );
}

const eventLabels: Record<string, string> = {
  opened: 'Valuation asked',
  reopened: 'Exchange reopened',
  cancelled: 'Exchange cancelled',
  taken: 'Taken',
  released: 'Put back in the queue',
  assigned: 'Assigned',
  priority: 'Priority changed',
  note: 'Note',
  followup_set: 'Follow-up set',
  followup_cleared: 'Follow-up cleared',
  inspection_booked: 'Inspection booked',
  inspection_moved: 'Inspection moved',
  inspection_saved: 'Inspection saved',
  inspected: 'Inspection done',
  price_proposed: 'Price proposed',
  approved: 'Price approved',
  approval_returned: 'Price sent back',
  offered: 'Offer made',
  offer_revised: 'Offer revised',
  offer_revised_after_recheck: 'Offer lowered after the re-check',
  accepted: 'Customer accepted',
  rejected: 'Customer declined',
  papers_updated: 'Papers updated',
  picked_up: 'Old car taken in',
  transfer_submitted: 'RC transfer filed',
  completed: 'RC transferred, sent to the yard',
  booking_linked: 'Moved onto the booking',
  booking_cancelled: 'Booking cancelled',
  booking_reactivated: 'Booking active again',
  lead_lost: 'Lead lost',
  demo_seed: 'Demo data',
};

export function exchangeEventLabel(event: string) {
  return eventLabels[event] ?? event.replaceAll('_', ' ');
}

/** "Thu 18 Dec, 11:00" */
export function whenLabel(value: string | null | undefined) {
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

/** The gap between what the customer expects and what the desk offers, as a percentage. */
export function gapPercent(expected: number | null, offered: number | null) {
  if (!expected || !offered || expected <= 0) return null;
  return Math.round(((expected - offered) / expected) * 100);
}
