'use client';

import { useQuery } from '@tanstack/react-query';
import { CalendarClock, CarFront, CheckCircle2, CircleDashed, Ticket } from 'lucide-react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  caseStatusLabels,
  caseStatusVariant,
  fetchBookingDelivery,
  type BookingDelivery,
} from './delivery-api';
import { slotLabel } from './delivery-shared';

/**
 * The delivery status of a booking (or every booking of a customer) for Sales and anyone else who
 * can see the booking: what still blocks the car and which department owns it, the slot, and the
 * gate pass once delivered. Read-only; only the Delivery desk changes the case. Renders nothing
 * when there is no delivery case or the read fails.
 */
export function DeliveryStatusCard({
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
      'booking-delivery',
      ...workspaceQueryScope(session),
      bookingId ?? '',
      customerId ?? '',
    ],
    queryFn: ({ signal }) => fetchBookingDelivery({ bookingId, customerId }, signal),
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

function CaseCard({ row }: { row: BookingDelivery }) {
  const lines = row.readiness?.lines ?? [];
  const pending = lines.filter((line) => !line.ok);
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <CarFront className="size-4 text-slate-500" />
        <span className="font-semibold text-heading">Delivery · {row.booking_number}</span>
        <Badge variant={caseStatusVariant[row.status]} className="rounded px-2 py-0 text-[11px]">
          {caseStatusLabels[row.status]}
        </Badge>
        {row.assigned_user_name ? (
          <span className="text-xs text-muted-foreground">with {row.assigned_user_name}</span>
        ) : null}
      </div>
      {row.status === 'DELIVERED' ? (
        <p className="mt-2 flex items-center gap-1.5 text-xs text-emerald-700">
          <Ticket className="size-3.5" />
          Delivered {slotLabel(row.delivered_at)}
          {row.gate_pass_number ? ` · gate pass ${row.gate_pass_number}` : ''}
        </p>
      ) : row.status === 'CANCELLED' ? (
        <p className="mt-2 text-xs text-muted-foreground">{row.close_reason ?? 'Cancelled'}</p>
      ) : (
        <>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
            <span>
              Promised{' '}
              {row.promised_date
                ? new Date(row.promised_date).toLocaleDateString('en-IN', {
                    day: '2-digit',
                    month: 'short',
                  })
                : '—'}
            </span>
            <span className="flex items-center gap-1">
              <CalendarClock className="size-3.5" />
              {row.slot
                ? `${slotLabel(row.slot.starts_at)} · ${row.slot.bay_name}${row.slot.customer_informed ? '' : ' · customer not told yet'}`
                : 'No slot booked'}
            </span>
          </div>
          {pending.length === 0 ? (
            <p className="mt-2 flex items-center gap-1.5 text-xs font-medium text-emerald-700">
              <CheckCircle2 className="size-3.5" />
              Everything is in place for delivery
            </p>
          ) : (
            <ul className="mt-2 space-y-1">
              {pending.map((line) => (
                <li key={line.key} className="flex items-start gap-1.5 text-xs">
                  <CircleDashed className="mt-0.5 size-3.5 shrink-0 text-rose-500" />
                  <span className="text-heading">
                    {line.label}
                    {line.detail ? (
                      <span className="text-muted-foreground"> · {line.detail}</span>
                    ) : null}
                    {line.department ? (
                      <span className="ml-1 rounded bg-slate-100 px-1 py-px text-[10px] text-slate-600">
                        {line.department}
                      </span>
                    ) : null}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
