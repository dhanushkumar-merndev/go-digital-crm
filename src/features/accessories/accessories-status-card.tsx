'use client';

import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, MessageSquarePlus, Package } from 'lucide-react';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  fetchBookingAccessoriesCard,
  fetchCustomerAccessoriesCards,
  itemStatusLabels,
  requestAccessoryChange,
  rupees,
  type BookingAccessoriesCard,
} from './accessories-api';
import {
  BlockerText,
  JobStageBadge,
  TextDialog,
  dateOnly,
  fittedText,
  useAccessoriesAction,
} from './accessories-shared';

/**
 * The accessories of a booking, or of every booking of a customer, for Sales, Delivery and anyone
 * who can see the booking (owner plan 2026-12-17): the items, the fitting job's stage and what it
 * waits for, add-ons the customer now owes, and the Delivery gate. The booking's Sales Consultant
 * can ask the desk for a change. Renders nothing when there are no accessories or the read fails.
 */
export function AccessoriesStatusCard({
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
      'accessories',
      'status-card',
      ...workspaceQueryScope(session),
      bookingId ?? '',
      customerId ?? '',
    ],
    queryFn: async ({ signal }) =>
      bookingId
        ? [await fetchBookingAccessoriesCard(bookingId, signal)]
        : fetchCustomerAccessoriesCards(customerId ?? '', signal),
    enabled: Boolean(bookingId || customerId),
    staleTime: 60_000,
    retry: retryRpcRead,
  });
  if (query.isPending) return <Skeleton className={cn('h-24 rounded-xl', className)} />;
  const cards = (query.data ?? []).filter((card) => card.job || card.items.length > 0);
  if (query.isError || cards.length === 0) return null;
  return (
    <div className={cn('space-y-3', className)}>
      {cards.map((card) => (
        <AccessoriesCard key={card.booking_id} card={card} />
      ))}
    </div>
  );
}

function AccessoriesCard({ card }: { card: BookingAccessoriesCard }) {
  const [asking, setAsking] = useState(false);
  const ask = useAccessoriesAction(requestAccessoryChange, 'Sent to the Accessories desk', () =>
    setAsking(false),
  );
  const job = card.job;
  const items = card.items.filter((item) => item.status !== 'CANCELLED');
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Package className="size-4 text-slate-500" />
        <span className="font-semibold text-heading">
          Accessories · {card.booking_number}
          {job ? ` · ${job.job_number}` : ''}
        </span>
        {job ? <JobStageBadge stage={job.stage} /> : null}
        {job?.assigned_user_name ? (
          <span className="text-xs text-muted-foreground">with {job.assigned_user_name}</span>
        ) : null}
        {card.can_request ? (
          <Button
            size="sm"
            variant="outline"
            className="ml-auto h-7"
            onClick={() => setAsking(true)}
          >
            <MessageSquarePlus className="size-3.5" />
            Ask the desk
          </Button>
        ) : null}
      </div>
      {job ? (
        <p className="mt-1 text-xs text-muted-foreground">
          {fittedText(job.counts.fitted, job.counts.total)}
          {job.stage === 'DONE' && job.completed_at
            ? ` · checked ${dateOnly(job.completed_at)}`
            : job.due_on
              ? ` · fit by ${dateOnly(job.due_on)}`
              : ''}
          {card.addons > 0 ? ` · added after booking ${rupees(card.addons)}` : ''}
        </p>
      ) : null}
      {job ? <BlockerText blockers={job.blockers} /> : null}
      {items.length > 0 ? (
        <ul className="mt-2 divide-y rounded-md border text-xs">
          {items.map((item) => (
            <li key={item.id} className="flex items-center gap-2 px-3 py-1.5">
              <span className="min-w-0 flex-1 truncate text-heading">
                {item.name}
                {item.quantity > 1 ? ` ×${item.quantity}` : ''}
                {item.pack_name ? (
                  <span className="text-muted-foreground"> · {item.pack_name}</span>
                ) : null}
              </span>
              <span className="text-muted-foreground">
                {item.returned_at
                  ? 'Returned'
                  : item.approval_status === 'PENDING'
                    ? 'Waiting for the Manager'
                    : itemStatusLabels[item.status]}
              </span>
              <span className="w-20 text-right tabular-nums">
                {item.free_offer ? 'Free' : rupees(item.line_total)}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      <p
        className={cn(
          'mt-2 flex items-center gap-1.5 text-xs',
          card.gate.ok ? 'text-emerald-700' : 'text-amber-700',
        )}
      >
        {card.gate.ok ? <CheckCircle2 className="size-3.5" /> : null}
        Delivery: {card.gate.detail}
      </p>
      {job?.sales_note ? (
        <p className="mt-1 text-xs text-muted-foreground">Last request: {job.sales_note}</p>
      ) : null}
      {asking ? (
        <TextDialog
          title="Ask the Accessories desk"
          description="Say what the customer wants added, changed or removed. The desk adds items and any price change."
          label="Request"
          submitLabel="Send"
          minLength={3}
          pending={ask.isPending}
          onClose={() => setAsking(false)}
          onSubmit={(note) => ask.mutate({ bookingId: card.booking_id, note })}
        />
      ) : null}
    </div>
  );
}
