'use client';

import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight } from 'lucide-react';
import Link from 'next/link';
import { ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Button } from '@/components/ui/button';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { VoiceDialButton } from '@/features/calling/voice-dial-button';
import { AiCallInsights, AiCallTranscript, LeadPdfButton } from './ai-call-detail';
import { aiCallLanguageLabel } from './ai-call-script-definition';
import { AiCallCharges, AutoCallSuggestions, RecordingPlayer } from './auto-call-result-workspace';
import { aiCallOutcomeLabels, autoCallResultKey, fetchAutoCallResult } from './auto-call-api';

const length = (seconds: number | null) =>
  seconds ? `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s` : 'No talk';

/**
 * One AI call, opened from the call list: what was agreed, the lead details to apply, the
 * recording and every word. A manager also sees the Credits it took.
 */
export function AiCallSheet({
  callId,
  role,
  onClose,
}: {
  callId: string;
  role: string;
  onClose: () => void;
}) {
  const result = useQuery({
    queryKey: autoCallResultKey(callId),
    queryFn: ({ signal }) => fetchAutoCallResult(callId, signal),
    refetchInterval: (query) => (query.state.data?.call.finalized === false ? 10_000 : false),
  });
  const data = result.data;
  const outcome = data?.ai?.outcome;
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-2xl">
        <SheetHeader className="border-b px-6 py-4 pr-12">
          <SheetTitle>{data?.lead?.customer_name ?? 'AI call'}</SheetTitle>
          <SheetDescription>
            {data
              ? [
                  'AI call',
                  new Date(data.call.started_at).toLocaleString('en-IN', {
                    dateStyle: 'medium',
                    timeStyle: 'short',
                  }),
                  length(data.call.duration_seconds),
                  data.ai?.language ? aiCallLanguageLabel(data.ai.language) : null,
                ]
                  .filter(Boolean)
                  .join(' · ')
              : 'Loading…'}
          </SheetDescription>
        </SheetHeader>
        {data?.call.finalized ? (
          <div className="flex flex-wrap gap-2 border-b px-6 py-3">
            <LeadPdfButton data={data} />
            {data.lead && outcome !== 'DO_NOT_CALL' ? (
              <VoiceDialButton
                phone={data.lead.phone}
                name={data.lead.customer_name}
                label="Call again"
              />
            ) : null}
          </div>
        ) : null}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto bg-slate-50/40 px-6 py-5">
          {result.isError ? (
            <ErrorState
              title="This call could not be opened"
              description="It may belong to a lead outside your access."
              reference="GDM-AI-CALL"
              onRetry={() => void result.refetch()}
              retrying={result.isFetching}
            />
          ) : !data ? (
            <>
              <Skeleton className="h-28 rounded-xl" />
              <Skeleton className="h-52 rounded-xl" />
            </>
          ) : (
            <>
              <SectionCard
                className="h-auto"
                title="Summary"
                description={outcome ? aiCallOutcomeLabels[outcome] : undefined}
                action={
                  data.lead ? (
                    <Button asChild size="sm" variant="outline">
                      <Link href={`/${role}/leads/${data.lead.id}`}>
                        Open lead <ArrowUpRight className="size-3.5" />
                      </Link>
                    </Button>
                  ) : undefined
                }
              >
                <p className="text-sm leading-6 text-heading-soft">
                  {data.ai?.summary ??
                    (data.call.finalized
                      ? 'The customer did not talk long enough for a summary.'
                      : 'The summary appears when the call ends.')}
                </p>
              </SectionCard>
              <SectionCard
                className="h-auto"
                title="Lead details from the call"
                description="Nothing changes on the lead until it is applied. Check each value against the transcript."
              >
                {data.call.finalized ? (
                  <AutoCallSuggestions
                    key={Object.keys(data.applied).join(',')}
                    callId={callId}
                    data={data}
                  />
                ) : (
                  <p className="text-sm text-muted-foreground">
                    Details appear when the call ends.
                  </p>
                )}
              </SectionCard>
              <SectionCard className="h-auto" title="Recording">
                <RecordingPlayer recordings={data.recordings} />
              </SectionCard>
              <AiCallInsights data={data} />
              <AiCallCharges data={data} />
              <SectionCard className="h-auto" title="Transcript">
                <AiCallTranscript data={data} />
              </SectionCard>
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
