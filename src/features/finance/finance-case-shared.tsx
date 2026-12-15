'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { toast } from '@/components/ui/toast';
import { cn } from '@/lib/utils';
import { financeErrorText, isFinanceConflict } from './finance-api';

/** Every Finance query family a case change can move. */
export const financeQueryFamilies = [
  'finance-case',
  'finance-cases',
  'finance-dashboard',
  'finance-performance',
  'finance-lenders',
  'booking-finance',
  'finance-activity',
  // A disbursal posts a booking payment.
  'booking-payments',
] as const;

export function useInvalidateFinance() {
  const queryClient = useQueryClient();
  return () => {
    for (const key of financeQueryFamilies) void queryClient.invalidateQueries({ queryKey: [key] });
  };
}

/**
 * A case mutation: success toast, refresh of every Finance view, and on failure the reason in
 * words. A conflict (someone else changed the case) refreshes too, so the next try works.
 */
export function useFinanceAction<Input, Result>(
  run: (input: Input) => Promise<Result>,
  success: string | ((input: Input, result: Result) => string),
  onSuccess?: (result: Result, input: Input) => void,
) {
  const invalidate = useInvalidateFinance();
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
      toast.add({ type: 'error', title: 'Not saved', description: financeErrorText(error) });
      if (isFinanceConflict(error)) invalidate();
    },
  });
}

export function dateTime(value: string | null | undefined) {
  if (!value) return '—';
  return new Date(value).toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function dateOnly(value: string | null | undefined) {
  if (!value) return '—';
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00`) : new Date(value);
  return date.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
}

export function todayIso() {
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 10);
}

/** A label above a value, the read-only twin of FormDialogField. */
export function InfoItem({
  label,
  children,
  className,
}: {
  label: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('min-w-0', className)}>
      <p className="text-[11px] font-medium text-muted-foreground">{label}</p>
      <div className="mt-0.5 break-words text-sm leading-snug text-heading">{children}</div>
    </div>
  );
}

export function SectionCard({
  title,
  action,
  children,
  className,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn('rounded-xl border border-slate-200/90 bg-white p-4', className)}>
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-heading">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

export function numberOrNull(value: string) {
  const trimmed = value.replaceAll(',', '').trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

export function inputValue(value: number | null | undefined) {
  return value === null || value === undefined ? '' : String(value);
}

const eventLabels: Record<string, string> = {
  opened: 'Finance case opened',
  reopened: 'Case reopened',
  cancelled: 'Case cancelled',
  rejected: 'Case closed as rejected',
  status: 'Stage changed',
  taken: 'Taken',
  released: 'Put back in the queue',
  assigned: 'Assigned',
  priority: 'Priority changed',
  note: 'Note',
  followup_set: 'Follow-up set',
  followup_cleared: 'Follow-up cleared',
  loan_updated: 'Loan details updated',
  document_added: 'Document added to the checklist',
  document_attach: 'Document uploaded',
  document_seen_offline: 'Original seen in person',
  document_verify: 'Document verified',
  document_reject: 'Document rejected',
  document_reset: 'Document reset to missing',
  document_waive: 'Document marked not needed',
  document_require: 'Document marked needed',
  application_submitted: 'Sent to lender',
  application_edited: 'Application edited',
  application_under_review: 'Lender reviewing',
  application_query_raised: 'Lender raised a query',
  application_approved: 'Lender approved',
  application_rejected: 'Lender rejected',
  application_withdrawn: 'Application withdrawn',
  offer_chosen: 'Offer chosen',
  do_received: 'DO received — finance cleared',
  disbursed: 'Loan disbursed',
  payout_recorded: 'Payout updated',
  customer_documents_sent: 'Document list sent to customer',
  customer_offers_sent: 'Offers sent to customer',
};

export function financeEventLabel(event: string) {
  return eventLabels[event] ?? event.replaceAll('_', ' ');
}
