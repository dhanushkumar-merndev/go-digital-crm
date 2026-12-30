'use client';

import { Lock } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { Badge } from '@/components/ui/badge';
import { formatDateTime } from '@/lib/format';
import { cn } from '@/lib/utils';
import type { TicketMessage, TicketStatus } from './support-ticket-api';

const statusLook = {
  NEW: { variant: 'info', platform: 'New', dealership: 'Sent' },
  OPEN: { variant: 'warning', platform: 'Needs an answer', dealership: 'With us' },
  WAITING: { variant: 'violet', platform: 'Answered', dealership: 'We answered' },
  SOLVED: { variant: 'success', platform: 'Solved', dealership: 'Solved' },
} as const;

/** The same status in the words of whoever reads it. */
export function TicketStatusBadge({
  status,
  side,
}: {
  status: TicketStatus;
  side: 'platform' | 'dealership';
}) {
  return <Badge variant={statusLook[status].variant}>{statusLook[status][side]}</Badge>;
}

/** Own messages on the right, the other side on the left, private notes across in yellow. */
export function TicketThread({
  messages,
  side,
}: {
  messages: TicketMessage[];
  side: 'platform' | 'dealership';
}) {
  const end = useRef<HTMLDivElement>(null);
  const last = messages.at(-1)?.id;
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'nearest' });
  }, [last]);
  const ours = side === 'platform' ? 'PLATFORM' : 'DEALERSHIP';
  return (
    <ol className="space-y-3">
      {messages.map((message) => {
        const note = message.side === 'NOTE';
        const own = message.side === ours;
        return (
          <li
            key={message.id}
            className={cn(
              'rounded-xl p-3',
              note
                ? 'border border-dashed border-amber-300 bg-amber-50'
                : own
                  ? 'ml-8 rounded-tr-sm bg-blue-50'
                  : 'mr-8 rounded-tl-sm bg-muted',
            )}
          >
            <p
              className={cn(
                'flex flex-wrap items-center gap-x-2 text-[11px] font-semibold',
                note ? 'text-amber-800' : own ? 'text-blue-700' : 'text-muted-foreground',
              )}
            >
              {note ? <Lock className="size-3" aria-hidden /> : null}
              {note ? `Private note · ${message.by}` : message.by}
              <span className="font-normal text-muted-foreground">
                {formatDateTime(message.created_at)}
              </span>
            </p>
            <p className="mt-1 whitespace-pre-wrap break-words text-sm text-heading">
              {message.body}
            </p>
          </li>
        );
      })}
      <div ref={end} />
    </ol>
  );
}

/** "3 hours", "2 days": how long someone has been waiting. */
export function waitText(since: string, now = Date.now()) {
  return minutesText(Math.max(0, Math.round((now - new Date(since).getTime()) / 60_000)));
}
export function minutesText(minutes: number) {
  const say = (value: number, word: string) => `${value} ${word}${value === 1 ? '' : 's'}`;
  if (minutes < 1) return 'Under a minute';
  if (minutes < 60) return say(minutes, 'minute');
  if (minutes < 60 * 48) return say(Math.round(minutes / 60), 'hour');
  return say(Math.round(minutes / 1440), 'day');
}
