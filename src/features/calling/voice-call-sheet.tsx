'use client';

import { useMutation } from '@tanstack/react-query';
import { Copy, Link2 } from 'lucide-react';
import { useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Separator } from '@/components/ui/separator';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { ErrorState } from '@/components/shared/page-states';
import { cn } from '@/lib/utils';
import { CallChargeCard, CallRealCostCard } from './call-charge-cards';
import { CallerStars } from './caller-stars';
import { voiceErrorMessage, voiceSend } from './voice-api';
import type { CallDetail } from './voice-types';
import { duration, useVoice, when } from './use-voice';

const speaker: Record<CallDetail['transcript'][number]['role'], string> = {
  user: 'Customer',
  assistant: 'AI agent',
  staff: 'Staff',
  tool: 'Action',
};

/** A recording link someone outside the CRM can open, for as long as Settings allows. */
function RecordingLink({ callId, organizationId }: { callId: string; organizationId?: string }) {
  const [copied, setCopied] = useState<string | null>(null);
  const create = useMutation({
    meta: { toast: false },
    mutationFn: () =>
      voiceSend<{ url: string; hours: number; expires_at: string }>(
        'POST',
        `calls/${callId}/recording-link`,
        undefined,
        organizationId,
      ),
    onSuccess: async (link) => {
      try {
        await navigator.clipboard.writeText(link.url);
        setCopied(`Link copied. It works until ${when(link.expires_at)}.`);
      } catch {
        setCopied(link.url);
      }
    },
  });
  return (
    <div className="grid gap-1">
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="justify-self-start"
        disabled={create.isPending}
        onClick={() => create.mutate()}
      >
        {copied ? <Copy className="size-4" /> : <Link2 className="size-4" />}
        {create.isPending ? 'Making link…' : 'Copy recording link'}
      </Button>
      {copied ? <p className="break-all text-xs text-muted-foreground">{copied}</p> : null}
      {create.isError ? (
        <p className="text-xs text-destructive">{voiceErrorMessage(create.error)}</p>
      ) : null}
    </div>
  );
}

function fieldValue(value: unknown) {
  if (value == null || value === '') return null;
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** One voice-server call: what was said, how the caller behaved, and its recording. */
export function VoiceCallSheet({
  callId,
  organizationId,
  onClose,
}: {
  callId: string;
  /** Super Admin only: the dealership the call belongs to. */
  organizationId?: string;
  onClose: () => void;
}) {
  const call = useVoice<CallDetail>(`calls/${callId}`, undefined, organizationId);
  const data = call.data;
  const fields = Object.entries(data?.extracted_fields ?? {})
    .map(([key, value]) => [key.replaceAll('_', ' '), fieldValue(value)] as const)
    .filter(([, value]) => value !== null);

  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" className="w-full sm:max-w-xl">
        <SheetHeader>
          <SheetTitle>{data?.lead_name || data?.to || 'Call'}</SheetTitle>
          <SheetDescription>
            {data
              ? `${data.direction === 'inbound' ? 'Incoming' : 'Outgoing'} · ${when(data.created_at)} · ${duration(data.duration_secs)}`
              : 'Loading the call'}
          </SheetDescription>
        </SheetHeader>
        {call.isPending ? (
          <div className="grid gap-3 p-4">
            <Skeleton className="h-6" />
            <Skeleton className="h-24" />
            <Skeleton className="h-48" />
          </div>
        ) : call.isError ? (
          <div className="p-4">
            <ErrorState reference="GDM-VOICE-CALL" onRetry={() => void call.refetch()} />
          </div>
        ) : data ? (
          <ScrollArea className="h-[calc(100vh-7rem)]">
            <div className="grid gap-4 p-4">
              {data.summary ? (
                <section className="grid gap-1.5">
                  <h3 className="text-sm font-medium">Summary</h3>
                  <p className="text-sm text-muted-foreground">{data.summary}</p>
                </section>
              ) : null}

              {fields.length ? (
                <section className="grid gap-1.5">
                  <h3 className="text-sm font-medium">What the call found</h3>
                  <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                    {fields.map(([label, value]) => (
                      <div key={label} className="contents">
                        <dt className="capitalize text-muted-foreground">{label}</dt>
                        <dd>{value}</dd>
                      </div>
                    ))}
                  </dl>
                  <p className="text-xs text-muted-foreground">
                    Suggestions only: lead fields change after a person reviews them.
                  </p>
                </section>
              ) : null}

              <section className="grid gap-1.5">
                <h3 className="text-sm font-medium">Caller behaviour</h3>
                <CallerStars rating={data.caller_rating} />
                {data.caller_rating_reason ? (
                  <p
                    className={cn(
                      'text-sm',
                      data.caller_flagged ? 'text-destructive' : 'text-muted-foreground',
                    )}
                  >
                    {data.caller_rating_reason}
                  </p>
                ) : null}
              </section>

              <section className="grid gap-2">
                <h3 className="text-sm font-medium">Recording</h3>
                {data.recording_url ? (
                  <>
                    <audio controls preload="none" src={data.recording_url} className="w-full" />
                    <RecordingLink callId={data.call_id} organizationId={organizationId} />
                  </>
                ) : (
                  <p className="text-sm text-muted-foreground">No recording for this call.</p>
                )}
              </section>

              <CallChargeCard charge={data.charge} />
              <CallRealCostCard cost={data.cost} usage={data.usage} charge={data.charge} />

              <Separator />
              <section className="grid gap-2">
                <h3 className="text-sm font-medium">Transcript</h3>
                {data.transcript.length ? (
                  <ol className="grid gap-2">
                    {data.transcript
                      .filter((line) => line.role !== 'tool')
                      .map((line) => (
                        <li key={line.seq} className="grid gap-0.5">
                          <span className="flex items-center gap-2 text-xs text-muted-foreground">
                            <span className="font-medium text-foreground">
                              {speaker[line.role]}
                            </span>
                            {line.interrupted ? <Badge variant="secondary">Cut off</Badge> : null}
                          </span>
                          <span className="text-sm">{line.text}</span>
                        </li>
                      ))}
                  </ol>
                ) : (
                  <p className="text-sm text-muted-foreground">No transcript for this call.</p>
                )}
              </section>
            </div>
          </ScrollArea>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}
