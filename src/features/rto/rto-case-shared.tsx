'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from '@/components/ui/toast';
import { isRtoConflict, rtoErrorText } from './rto-api';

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

/** Every RTO query family a case change can move. */
export const rtoQueryFamilies = [
  'rto-case',
  'rto-cases',
  'rto-dashboard',
  'rto-performance',
  'rto-offices',
  'rto-settings',
  'rto-plates-rc',
  'booking-rto',
] as const;

export function useInvalidateRto() {
  const queryClient = useQueryClient();
  return () => {
    for (const key of rtoQueryFamilies) void queryClient.invalidateQueries({ queryKey: [key] });
  };
}

/**
 * A case mutation: success toast, refresh of every RTO view, and on failure the reason in words.
 * A conflict (someone else changed the case) refreshes too, so the next try works.
 */
export function useRtoAction<Input, Result>(
  run: (input: Input) => Promise<Result>,
  success: string | ((input: Input, result: Result) => string),
  onSuccess?: (result: Result, input: Input) => void,
) {
  const invalidate = useInvalidateRto();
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
      toast.add({ type: 'error', title: 'Not saved', description: rtoErrorText(error) });
      if (isRtoConflict(error)) invalidate();
    },
  });
}

/** Registration number as people read it: KA03MX1234 → KA 03 MX 1234. */
export function formatRegistration(value: string | null | undefined) {
  if (!value) return '—';
  const bh = /^(\d{2})(BH)(\d{4})([A-Z]{1,2})$/.exec(value);
  if (bh) return `${bh[1]} ${bh[2]} ${bh[3]} ${bh[4]}`;
  const normal = /^([A-Z]{2})(\d{1,2})([A-Z]{0,3})(\d{1,4})$/.exec(value);
  if (normal) return [normal[1], normal[2], normal[3], normal[4]].filter(Boolean).join(' ');
  return value;
}

const eventLabels: Record<string, string> = {
  opened: 'RTO case opened',
  reopened: 'Case reopened',
  cancelled: 'Case cancelled',
  completed: 'Registration complete',
  taken: 'Taken',
  released: 'Put back in the queue',
  assigned: 'Assigned',
  priority: 'Priority changed',
  note: 'Note',
  followup_set: 'Follow-up set',
  followup_cleared: 'Follow-up cleared',
  details_updated: 'Registration details updated',
  checklist_synced: 'Checklist updated',
  document_added: 'Document added to the checklist',
  document_attach: 'Document uploaded',
  document_seen_offline: 'Original seen in person',
  document_verify: 'Document verified',
  document_reject: 'Document rejected',
  document_reset: 'Document reset to missing',
  document_waive: 'Document marked not needed',
  document_require: 'Document marked needed',
  payment_added: 'Tax and fees paid',
  payment_voided: 'Fee line voided',
  submitted: 'Applied on Vahan',
  query_raised: 'RTO raised a query',
  resubmitted: 'Query answered, resubmitted',
  temporary_issued: 'Temporary registration issued',
  registered: 'Registration number allotted',
  number_corrected: 'Number corrected',
  plate_ordered: 'Number plate ordered',
  plate_received: 'Number plate received',
  plate_fitted: 'Number plate fitted',
  fitment_uploaded: 'Plate fitment uploaded on Vahan',
  rc_dispatched: 'RC card posted by the RTO',
  rc_received: 'RC card received at showroom',
  rc_handed: 'RC card handed over',
  customer_documents_sent: 'Paper list sent to customer',
  customer_number_sent: 'Number sent to customer',
  customer_rc_ready_sent: 'RC-ready message sent to customer',
  booking_cancelled: 'Booking cancelled',
  booking_reactivated: 'Booking active again',
  demo_seed: 'Demo data',
};

export function rtoEventLabel(event: string) {
  return eventLabels[event] ?? event.replaceAll('_', ' ');
}
