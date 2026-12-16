'use client';

import { useQuery } from '@tanstack/react-query';
import { HandCoins, Repeat2, ThumbsDown, ThumbsUp } from 'lucide-react';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { Button } from '@/components/ui/button';
import { istToday } from '@/components/ui/day-picker';
import { Skeleton } from '@/components/ui/skeleton';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import { fetchBookingExchange, rupees, type BookingExchange } from './exchange-api';
import { AnswerDialog } from './exchange-case-work';
import { ExchangeStatusBadge, dateOnly, formatRegistration, whenLabel } from './exchange-shared';

/**
 * The exchange (old car) of a booking, or of every booking and enquiry of a customer, for Sales and
 * anyone who can see the booking: the stage, the offer and its validity, the credit once the car
 * is in, and the RC transfer. Sales records the customer's answer to an offer here. Renders
 * nothing when there is no exchange or the read fails.
 */
export function ExchangeStatusCard({
  bookingId,
  customerId,
  className,
}: {
  bookingId?: string;
  customerId?: string;
  className?: string;
}) {
  const session = useWorkspaceSession();
  const query = useQuery({
    queryKey: [
      'booking-exchange',
      ...workspaceQueryScope(session),
      bookingId ?? '',
      customerId ?? '',
    ],
    queryFn: ({ signal }) => fetchBookingExchange({ bookingId, customerId }, signal),
    enabled: Boolean(bookingId || customerId),
    staleTime: 60_000,
    retry: retryRpcRead,
  });
  if (query.isPending) return <Skeleton className={cn('h-24 rounded-xl', className)} />;
  if (query.isError || !query.data?.length) return null;
  return (
    <div className={cn('space-y-3', className)}>
      {query.data.map((row) => (
        <CaseCard key={row.id} row={row} />
      ))}
    </div>
  );
}

function CaseCard({ row }: { row: BookingExchange }) {
  const [answer, setAnswer] = useState<boolean | null>(null);
  const expired =
    row.status === 'OFFERED' &&
    row.offer_valid_until !== null &&
    row.offer_valid_until < istToday();
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Repeat2 className="size-4 text-slate-500" />
        <span className="font-semibold text-heading">
          Exchange · {row.case_number}
          {row.booking_number ? ` · ${row.booking_number}` : ''}
        </span>
        <ExchangeStatusBadge status={row.status} />
        {row.assigned_user_name ? (
          <span className="text-xs text-muted-foreground">with {row.assigned_user_name}</span>
        ) : null}
      </div>
      <p className="mt-1 text-xs text-muted-foreground">
        {row.vehicle ?? 'Old car'}
        {row.registration ? ` · ${formatRegistration(row.registration)}` : ''}
        {row.expected_value ? ` · customer expects ${rupees(row.expected_value)}` : ''}
      </p>
      {row.status === 'CANCELLED' || row.status === 'REJECTED' ? (
        <p className="mt-2 text-xs text-muted-foreground">{row.close_reason ?? 'Closed'}</p>
      ) : row.status === 'OFFERED' ? (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs">
            <span className="font-medium text-heading">Offer {rupees(row.offered_value)}</span>
            <span className={cn('ml-1', expired ? 'text-rose-700' : 'text-muted-foreground')}>
              {expired
                ? '· expired, ask the Exchange desk to offer again'
                : `· valid till ${dateOnly(row.offer_valid_until)}`}
            </span>
          </p>
          {row.can_answer ? (
            <span className="inline-flex gap-1">
              <Button size="sm" variant="outline" className="h-7" onClick={() => setAnswer(false)}>
                <ThumbsDown className="size-3.5" />
                Declined
              </Button>
              <Button size="sm" className="h-7" disabled={expired} onClick={() => setAnswer(true)}>
                <ThumbsUp className="size-3.5" />
                Accepted
              </Button>
            </span>
          ) : null}
        </div>
      ) : row.status === 'ACCEPTED' ? (
        <p className="mt-2 text-xs text-heading">
          Agreed {rupees(row.agreed_value)}. The Exchange desk takes the old car in
          {row.booking_number ? ' and credits the booking' : ' once the new car is booked'};
          Delivery waits for it.
        </p>
      ) : row.status === 'PICKED_UP' || row.status === 'COMPLETED' ? (
        <div className="mt-2 space-y-1 text-xs">
          <p className="flex items-center gap-1.5 text-emerald-700">
            <HandCoins className="size-3.5" />
            Taken in {dateOnly(row.picked_up_at)} · {rupees(row.credit_amount)} credited to the
            booking
            {row.loan_payoff_amount ? ` (loan of ${rupees(row.loan_payoff_amount)} paid off)` : ''}
          </p>
          {row.shortfall_amount ? (
            <p className="text-rose-700">
              The loan was more than the price: the customer owes {rupees(row.shortfall_amount)}.
            </p>
          ) : null}
          <p className="text-muted-foreground">
            {row.rc_transferred_on
              ? `RC transferred ${dateOnly(row.rc_transferred_on)}`
              : 'RC transfer in progress'}
          </p>
        </div>
      ) : (
        <p className="mt-2 text-xs text-muted-foreground">
          {row.inspection_at && row.status === 'INSPECTION_SCHEDULED'
            ? `Inspection ${whenLabel(row.inspection_at)}`
            : row.stage}
        </p>
      )}
      {answer !== null ? (
        <AnswerDialog
          detail={{
            id: row.id,
            version: row.version,
            case_number: row.case_number,
            price: { offered_value: row.offered_value, offer_valid_until: row.offer_valid_until },
          }}
          accept={answer}
          onClose={() => setAnswer(null)}
        />
      ) : null}
    </div>
  );
}
