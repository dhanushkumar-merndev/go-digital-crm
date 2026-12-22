'use client';

import { Check, MessageCircle, Printer, TriangleAlert } from 'lucide-react';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { SectionCard } from '@/components/shared/section-card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { CallerStars } from '@/features/calling/caller-stars';
import { SpeakerTranscript } from '@/features/calls/speaker-transcript';
import { spokenLanguageName } from '@/features/calls/spoken-language';
import { aiCallOutcomeLabels, type AutoCallResult } from './auto-call-api';
import { autoIvrFieldLabel, displayFieldValue } from './auto-ivr-definition';

// The parts of an AI call the voice agents dashboard also shows (owner request 2026-12-22): the
// caller's behaviour, the AI's own review, objections and what to send. No money is in here.

const mistakeLabels: Record<string, string> = {
  repeated_question: 'Asked again',
  ignored_question: 'Missed a question',
  wrong_fact: 'Wrong information',
  too_long: 'Talked too long',
  wrong_language: 'Wrong language',
  missed_detail: 'Missed a detail',
  pushy: 'Too pushy',
  bad_ending: 'Poor ending',
};

/** The AI writes a plain date when it can, and the customer's own words when it cannot. */
const spokenDate = (value: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? new Date(`${value}T00:00:00`).toLocaleDateString('en-IN', { dateStyle: 'medium' })
    : value;

export const callTurns = (data: AutoCallResult) =>
  data.detail?.turns.length ? data.detail.turns : (data.transcript ?? []);

export function AiCallTranscript({ data }: { data: AutoCallResult }) {
  const turns = callTurns(data);
  if (!turns.length)
    return <p className="text-sm text-muted-foreground">No transcript for this call.</p>;
  return (
    <SpeakerTranscript turns={turns} fallbackText={null} separationMethod="PROVIDER_CHANNEL" />
  );
}

export function AiCallInsights({ data }: { data: AutoCallResult }) {
  const detail = data.detail;
  if (!detail) return null;
  return (
    <>
      {detail.caller_rating !== null ? (
        <SectionCard className="h-auto" title="Customer behaviour">
          <CallerStars rating={detail.caller_rating} />
          {detail.caller_rating_reason ? (
            <p className="mt-1.5 text-sm text-heading-soft">{detail.caller_rating_reason}</p>
          ) : null}
        </SectionCard>
      ) : null}
      {detail.objections.length || detail.send_on_whatsapp.length || detail.follow_up_date ? (
        <SectionCard className="h-auto" title="To follow up">
          <div className="space-y-3 text-sm text-heading-soft">
            {detail.follow_up_date ? (
              <p>Asked for a call on {spokenDate(detail.follow_up_date)}</p>
            ) : null}
            {detail.send_on_whatsapp.length ? (
              <div>
                <h4 className="text-xs font-medium text-muted-foreground">Send on WhatsApp</h4>
                <ul className="mt-1 space-y-1">
                  {detail.send_on_whatsapp.map((topic) => (
                    <li key={topic} className="flex gap-2">
                      <MessageCircle className="mt-0.5 size-3.5 shrink-0 text-emerald-600" />
                      {topic}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {detail.objections.length ? (
              <div>
                <h4 className="text-xs font-medium text-muted-foreground">Objections</h4>
                <ul className="mt-1 list-disc space-y-1 pl-4">
                  {detail.objections.map((objection) => (
                    <li key={objection}>{objection}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        </SectionCard>
      ) : null}
      {detail.review_score !== null ? (
        <SectionCard
          className="h-auto"
          title="How the AI agent did"
          description="AI checks its own call"
          action={
            <Badge
              variant={
                detail.review_score >= 7
                  ? 'success'
                  : detail.review_score >= 5
                    ? 'warning'
                    : 'destructive'
              }
            >
              {detail.review_score} / 10
            </Badge>
          }
        >
          <ul className="space-y-2 text-sm text-heading-soft">
            {detail.went_well.map((line) => (
              <li key={line} className="flex gap-2">
                <Check className="mt-0.5 size-3.5 shrink-0 text-emerald-600" />
                {line}
              </li>
            ))}
            {detail.mistakes.map((mistake) => (
              <li key={mistake.what} className="flex gap-2">
                <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-amber-600" />
                <span>
                  <span className="font-medium text-heading">
                    {mistakeLabels[mistake.kind ?? ''] ?? 'Could be better'}:
                  </span>{' '}
                  {mistake.what}
                </span>
              </li>
            ))}
          </ul>
        </SectionCard>
      ) : null}
    </>
  );
}

/** Opens the browser's print window with the call as a clean document, to save as a PDF. */
export function LeadPdfButton({ data }: { data: AutoCallResult }) {
  const [printing, setPrinting] = useState(false);
  useEffect(() => {
    if (!printing) return;
    const done = () => setPrinting(false);
    window.addEventListener('afterprint', done);
    const frame = requestAnimationFrame(() => window.print());
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('afterprint', done);
    };
  }, [printing]);
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setPrinting(true)}>
        <Printer className="size-3.5" /> Lead PDF
      </Button>
      {printing ? createPortal(<LeadDocument data={data} />, document.body) : null}
    </>
  );
}

function LeadDocument({ data }: { data: AutoCallResult }) {
  const found = Object.entries(data.suggestions).filter(
    ([field]) => field !== 'callback_requested',
  );
  const facts: Array<[string, string]> = [
    ['Phone', data.lead?.phone ?? '—'],
    [
      'Called',
      new Date(data.call.started_at).toLocaleString('en-IN', {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: 'Asia/Kolkata',
      }),
    ],
    ['Result', data.ai?.outcome ? aiCallOutcomeLabels[data.ai.outcome] : '—'],
    ...found.map(([field, value]): [string, string] => [
      autoIvrFieldLabel(field),
      displayFieldValue(field, value),
    ]),
  ];
  return (
    <article data-print-document className="hidden bg-white p-8 text-sm text-black print:block">
      <h1 className="text-xl font-bold">{data.lead?.customer_name ?? 'AI call'}</h1>
      <p className="mt-2">{data.ai?.summary}</p>
      <dl className="mt-4 grid grid-cols-[auto_1fr] gap-x-6 gap-y-1">
        {facts.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-gray-600">{label}</dt>
            <dd className="font-medium">{value}</dd>
          </div>
        ))}
      </dl>
      {data.detail?.objections.length ? (
        <>
          <h2 className="mt-5 font-semibold">Objections</h2>
          <ul className="list-disc pl-5">
            {data.detail.objections.map((objection) => (
              <li key={objection}>{objection}</li>
            ))}
          </ul>
        </>
      ) : null}
      <h2 className="mt-5 font-semibold">
        Conversation{data.ai?.language ? ` (${spokenLanguageName(data.ai.language)})` : ''}
      </h2>
      {callTurns(data).map((turn, index) => (
        <p key={index} className="mt-1 break-inside-avoid">
          <span className="font-medium">
            {turn.speaker === 'AGENT'
              ? 'Agent'
              : turn.speaker === 'CUSTOMER'
                ? 'Customer'
                : 'Unclear'}
            :
          </span>{' '}
          {turn.text}
        </p>
      ))}
    </article>
  );
}
