'use client';

import { TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { EmptyState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Alert, AlertDescription } from '@/components/ui/alert';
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
import { CallerStars } from './caller-stars';
import { callStatus, handledByLabel } from './voice-call-labels';
import { VoiceCallSheet } from './voice-call-sheet';
import { voiceCallingEnabled } from './voice-flag';
import type { CallList } from './voice-types';
import { duration, useVoice, when } from './use-voice';

/**
 * A phone number as the voice server stores it (E.164). Indian 10-digit mobiles get +91;
 * anything that cannot be read as a number gives null.
 */
export function voicePhone(phone: string | null | undefined) {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, '');
  if (phone.trim().startsWith('+'))
    return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null;
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  return null;
}

/**
 * AI agent, IVR and staff calls the built-in voice server handled for this customer's
 * number: how the caller behaved (stars, abusive flag), and each call's transcript and
 * recording. Shown only where the voice server runs.
 */
export function VoiceCallHistory({ phone }: { phone: string | null | undefined }) {
  const number = voicePhone(phone);
  if (!voiceCallingEnabled || !number) return null;
  return <History number={number} />;
}

function History({ number }: { number: string }) {
  const [openCall, setOpenCall] = useState<string | null>(null);
  const calls = useVoice<CallList>(`calls?phone=${encodeURIComponent(number)}&limit=25`);
  const rows = calls.data?.calls ?? [];
  const flagged = rows.filter((call) => call.caller_rating != null && call.caller_rating <= 2);

  return (
    <SectionCard
      title="Calls through the phone line"
      description="AI agent, IVR and staff calls to this number. Open a call for its transcript and recording."
      flush
    >
      {calls.isPending ? (
        <div className="p-4">
          <Skeleton className="h-24" />
        </div>
      ) : calls.isError ? (
        <p className="p-4 text-sm text-muted-foreground">
          The calling server did not answer, so these calls cannot be shown right now.
        </p>
      ) : rows.length ? (
        <>
          {flagged.length ? (
            <div className="p-4 pb-0">
              <Alert variant="destructive">
                <TriangleAlert className="size-4" />
                <AlertDescription>
                  This caller used abusive language on {flagged.length}{' '}
                  {flagged.length === 1 ? 'call' : 'calls'}.
                  {flagged[0].caller_rating_reason ? ` ${flagged[0].caller_rating_reason}` : ''}
                </AlertDescription>
              </Alert>
            </div>
          ) : null}
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>When</TableHead>
                <TableHead>Direction</TableHead>
                <TableHead>Handled by</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Caller</TableHead>
                <TableHead className="text-right">Length</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((call) => {
                const status = callStatus[call.status] ?? {
                  label: call.status,
                  variant: 'secondary' as const,
                };
                return (
                  <TableRow
                    key={call.call_id}
                    className="cursor-pointer"
                    tabIndex={0}
                    onClick={() => setOpenCall(call.call_id)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') setOpenCall(call.call_id);
                    }}
                  >
                    <TableCell>{when(call.created_at)}</TableCell>
                    <TableCell>{call.direction === 'inbound' ? 'Incoming' : 'Outgoing'}</TableCell>
                    <TableCell>
                      {call.handled_by === 'staff' && call.staff_name
                        ? call.staff_name
                        : handledByLabel[call.handled_by]}
                    </TableCell>
                    <TableCell>
                      <Badge variant={status.variant}>{status.label}</Badge>
                    </TableCell>
                    <TableCell>
                      <CallerStars rating={call.caller_rating} reason={call.caller_rating_reason} />
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {duration(call.duration_secs)}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
          {calls.data && calls.data.total > rows.length ? (
            <p className="px-4 py-2 text-xs text-muted-foreground">
              Latest {rows.length} of {calls.data.total} calls. All calls are under Calling.
            </p>
          ) : null}
        </>
      ) : (
        <EmptyState bare title="No calls through the phone line yet" />
      )}
      {openCall ? <VoiceCallSheet callId={openCall} onClose={() => setOpenCall(null)} /> : null}
    </SectionCard>
  );
}
