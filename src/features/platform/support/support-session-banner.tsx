'use client';

import { useQuery } from '@tanstack/react-query';
import { LifeBuoy } from 'lucide-react';
import Link from 'next/link';
import { formatCountdown, useCountdown } from '@/hooks/use-countdown';
import { fetchMyActiveSupportSessions, type ActiveSupportSession } from '../support-session-api';

function SessionStrip({ session }: { session: ActiveSupportSession }) {
  const left = useCountdown(session.expires_at);
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-amber-300 bg-amber-100 px-4 py-2 text-sm text-amber-950 lg:ml-[252px]">
      <span className="flex items-center gap-2 font-semibold uppercase tracking-wide">
        <LifeBuoy className="size-4" />
        Support session · {session.organization_name}
      </span>
      <span className="tabular-nums">{left > 0 ? `${formatCountdown(left)} left` : 'Ending'}</span>
      <span className="text-amber-900/80">
        Everything you change in this dealership is audited.
      </span>
      <Link
        href={`/super-admin/support-sessions/${session.request_id}`}
        className="ml-auto font-medium underline underline-offset-2"
      >
        Open session
      </Link>
    </div>
  );
}

/**
 * Fixed strip across the Super Admin workspace while one of their support windows is open,
 * so it is never forgotten. Polls once a minute; the countdown ticks locally.
 */
export function SupportSessionBanner() {
  const query = useQuery({
    queryKey: ['my-active-support-sessions'],
    queryFn: ({ signal }) => fetchMyActiveSupportSessions(signal),
    refetchInterval: 60_000,
    staleTime: 30_000,
  });
  if (!query.data?.length) return null;
  return (
    <div role="status">
      {query.data.map((session) => (
        <SessionStrip key={session.session_id} session={session} />
      ))}
    </div>
  );
}
