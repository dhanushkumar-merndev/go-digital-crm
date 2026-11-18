'use client';

import { Radio } from 'lucide-react';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useVoice } from './use-voice';
import type { LiveBoard, LiveStage } from './voice-types';

const stageLabel: Record<LiveStage['name'], string> = {
  dialing: 'Dialling',
  ringing: 'Ringing',
  menu: 'In the menu',
  queue: 'Waiting in queue',
  offered: 'Offered to staff',
  ringing_staff: 'Ringing staff',
  talking: 'Talking',
  ai: 'With the AI agent',
  message: 'Hearing a message',
  voicemail: 'Leaving voicemail',
};

const busyLabel = { offered: 'Offered a call', ringing: 'Phone ringing', on_call: 'On a call' };

function since(nowMs: number, sinceMs: number) {
  const seconds = Math.max(0, Math.floor((nowMs - sinceMs) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** Calls in progress and who is online, refreshed every 5 seconds while open. */
export function VoiceLiveBoard() {
  const board = useVoice<LiveBoard>('live', 5000);
  if (board.isPending)
    return (
      <div className="grid gap-4 xl:grid-cols-2">
        <Skeleton className="h-56" />
        <Skeleton className="h-56" />
      </div>
    );
  if (board.isError)
    return (
      <ErrorState
        title="Live calls could not be loaded"
        reference="GDM-VOICE-LIVE"
        onRetry={() => void board.refetch()}
        retrying={board.isFetching}
      />
    );
  const { calls, staff, now_ms: now } = board.data;
  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <SectionCard title="Calls in progress" description={`${calls.length} now`} flush>
        {calls.length ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Customer</TableHead>
                <TableHead>Direction</TableHead>
                <TableHead>Stage</TableHead>
                <TableHead className="text-right">Time</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {calls.map((call) => (
                <TableRow key={call.call_id}>
                  <TableCell>
                    <div className="font-medium">{call.name || call.number}</div>
                    <div className="text-xs text-muted-foreground">{call.number}</div>
                  </TableCell>
                  <TableCell>
                    <Badge variant={call.direction === 'inbound' ? 'info' : 'violet'}>
                      {call.direction === 'inbound' ? 'Incoming' : 'Outgoing'}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    {stageLabel[call.stage.name] ?? call.stage.name}
                    {call.stage.user_name ? ` · ${call.stage.user_name}` : ''}
                    {call.agent_name ? ` · ${call.agent_name}` : ''}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {since(now, call.stage.since_ms)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : (
          <EmptyState bare icon={Radio} title="No calls right now" />
        )}
      </SectionCard>
      <SectionCard
        title="Staff"
        description={`${staff.filter((person) => person.online).length} of ${staff.length} online`}
        flush
      >
        {staff.length ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Person</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Calls today</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {staff.map((person) => (
                <TableRow key={person.user_id}>
                  <TableCell className="font-medium">{person.name}</TableCell>
                  <TableCell>
                    {person.busy ? (
                      <Badge variant="warning">{busyLabel[person.busy]}</Badge>
                    ) : person.online ? (
                      <Badge variant="success">Online</Badge>
                    ) : (
                      <Badge variant="secondary">Offline</Badge>
                    )}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{person.calls_today}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : (
          <EmptyState
            bare
            title="Nobody has opened the calling desk yet"
            description="Telecallers and Sales Consultants appear here once they open the CRM."
          />
        )}
      </SectionCard>
    </div>
  );
}
