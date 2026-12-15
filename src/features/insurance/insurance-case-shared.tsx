'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from '@/components/ui/toast';
import { insuranceErrorText, isInsuranceConflict } from './insurance-api';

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

/** Every Insurance query family a case change can move. */
export const insuranceQueryFamilies = [
  'insurance-case',
  'insurance-cases',
  'insurance-dashboard',
  'insurance-performance',
  'insurance-insurers',
  'insurance-settings',
  'insurance-renewals',
  'booking-insurance',
] as const;

export function useInvalidateInsurance() {
  const queryClient = useQueryClient();
  return () => {
    for (const key of insuranceQueryFamilies)
      void queryClient.invalidateQueries({ queryKey: [key] });
  };
}

/**
 * A case mutation: success toast, refresh of every Insurance view, and on failure the reason in
 * words. A conflict (someone else changed the case) refreshes too, so the next try works.
 */
export function useInsuranceAction<Input, Result>(
  run: (input: Input) => Promise<Result>,
  success: string | ((input: Input, result: Result) => string),
  onSuccess?: (result: Result, input: Input) => void,
) {
  const invalidate = useInvalidateInsurance();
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
      toast.add({ type: 'error', title: 'Not saved', description: insuranceErrorText(error) });
      if (isInsuranceConflict(error)) invalidate();
    },
  });
}

/** Adds `years` to an ISO date and steps back a day: the last day a cover runs. */
export function coverEnd(start: string, years: number) {
  const [y, m, d] = start.split('-').map(Number);
  if (!y || !m || !d) return '';
  const end = new Date(Date.UTC(y + years, m - 1, d - 1));
  return end.toISOString().slice(0, 10);
}

const eventLabels: Record<string, string> = {
  opened: 'Insurance case opened',
  reopened: 'Case reopened',
  cancelled: 'Case cancelled',
  taken: 'Taken',
  released: 'Put back in the queue',
  assigned: 'Assigned',
  priority: 'Priority changed',
  note: 'Note',
  followup_set: 'Follow-up set',
  followup_cleared: 'Follow-up cleared',
  details_updated: 'Buyer, KYC or car details updated',
  quote_added: 'Quote added',
  quote_updated: 'Quote edited',
  quote_withdrawn: 'Quote withdrawn',
  quote_chosen: 'Customer chose a quote',
  covers_updated: 'Covers / Option Form updated',
  document_added: 'Document added to the checklist',
  document_attach: 'Document uploaded',
  document_seen_offline: 'Original seen in person',
  document_verify: 'Document verified',
  document_reject: 'Document rejected',
  document_reset: 'Document reset to missing',
  document_waive: 'Document marked not needed',
  document_require: 'Document marked needed',
  proposal_submitted: 'Proposal sent to the insurer',
  proposal_updated: 'Proposal edited',
  policy_issued: 'Policy issued — car insured',
  policy_updated: 'Policy details corrected',
  own_policy_started: 'Customer brings their own policy',
  own_policy_saved: 'Own policy details saved',
  own_policy_verified: 'Own policy checked — car insured',
  own_policy_undone: 'Back to dealer quotes',
  endorsement_request: 'Endorsement requested',
  endorsement_done: 'Endorsement done',
  endorsement_cancel: 'Endorsement cancelled',
  payout_recorded: 'Payout updated',
  customer_quotes_sent: 'Quotes sent to customer',
  customer_documents_sent: 'Document list sent to customer',
  customer_policy_sent: 'Policy details sent to customer',
  renewal_contact: 'Renewal: customer contacted',
  renewal_quote: 'Renewal: quote sent',
  renewal_renewed: 'Renewal: renewed',
  renewal_lost: 'Renewal: lost',
  renewal_followup: 'Renewal: follow-up set',
  renewal_reopen: 'Renewal reopened',
  demo_seed: 'Demo data',
};

export function insuranceEventLabel(event: string) {
  return eventLabels[event] ?? event.replaceAll('_', ' ');
}
