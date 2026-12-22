'use client';

import type { ReactNode } from 'react';
import { SectionCard } from '@/components/shared/section-card';
import { duration, inr } from './use-voice';
import type { CallCharge, CallCost, CallUsage } from './voice-types';

// What a call cost, for the roles allowed to know (owner decision 2026-12-22): managers see the
// Credits the dealership was charged, the Super Admin also the real cost and the margin. The
// voice bridge removes the figures for everyone else, so an absent figure means "not for you".

const credits = (value: number) =>
  `${new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 }).format(value)} ${value === 1 ? 'Credit' : 'Credits'}`;

function Row({
  label,
  note,
  value,
  strong,
}: {
  label: string;
  note?: string;
  value: ReactNode;
  strong?: boolean;
}) {
  return (
    <div className="flex items-start justify-between gap-4 px-4 py-2 text-sm">
      <dt className={strong ? 'font-semibold text-heading' : 'text-heading-soft'}>
        {label}
        {note ? (
          <span className="block text-xs font-normal text-muted-foreground">{note}</span>
        ) : null}
      </dt>
      <dd
        className={
          strong
            ? 'shrink-0 font-semibold tabular-nums text-heading'
            : 'shrink-0 tabular-nums text-heading-soft'
        }
      >
        {value}
      </dd>
    </div>
  );
}

/** What the dealership paid for this call, in Credits (1 Credit = ₹1). */
export function CallChargeCard({
  charge,
  aiCredits = 0,
}: {
  charge: CallCharge | null | undefined;
  /** The flat AI price of an answered AI call, from the dealership's Credits. */
  aiCredits?: number;
}) {
  if (!charge && !aiCredits) return null;
  const calling = charge?.total ?? null;
  return (
    <SectionCard className="h-auto" title="Credits charged" description="1 Credit = ₹1" flush>
      <dl className="divide-y divide-slate-100">
        {charge && calling === null ? (
          <Row label="Phone call" value={charge.pending ? 'Being worked out' : 'Not charged yet'} />
        ) : null}
        {charge && calling !== null && charge.lines.length === 0 ? (
          <Row label="Phone call" note="Not answered, so not charged" value={credits(calling)} />
        ) : null}
        {charge?.lines.map((line, index) => (
          <Row
            key={`${line.kind}-${index}`}
            label={line.label}
            note={`Talked ${duration(line.secs)} · charged for ${duration(line.billed_secs)}`}
            value={credits(line.amount)}
          />
        ))}
        {charge?.gst ? (
          <Row label={`GST ${charge.gst_percent ?? ''}%`} value={credits(charge.gst)} />
        ) : null}
        {aiCredits ? <Row label="AI agent price" value={credits(aiCredits)} /> : null}
        {calling !== null || aiCredits ? (
          <Row label="Total" value={credits((calling ?? 0) + aiCredits)} strong />
        ) : null}
      </dl>
    </SectionCard>
  );
}

/** What the call really cost the platform, and what was left after the charge. Super Admin only. */
export function CallRealCostCard({
  cost,
  usage,
  charge,
  aiCredits,
  seconds,
}: {
  cost: CallCost | undefined;
  /** Talk time, to show the cost of one minute. */
  seconds?: number | null;
  usage: CallUsage | undefined;
  charge: CallCharge | null | undefined;
  /** An AI agent call is sold at a flat price in Credits, compared with the cost including GST. */
  aiCredits?: number;
}) {
  if (!cost) return null;
  const { ai, telephony } = cost;
  const parts: { label: string; value: number | null; note?: string }[] = [
    {
      label: 'Phone line',
      value: telephony.call,
      note: telephony.pending
        ? 'Waiting for the phone provider'
        : telephony.billed_secs !== null
          ? `${duration(telephony.billed_secs)} billed`
          : undefined,
    },
    {
      label: 'Speech to text',
      value: ai.stt + ai.stt_staff + ai.stt_voicemail,
      note: usage?.stt_seconds ? `${duration(Math.round(usage.stt_seconds))} of audio` : undefined,
    },
    {
      label: 'Transcript check',
      value: ai.stt_retranscribe,
      note: 'The recording read once more after the call',
    },
    {
      label: 'AI voice',
      value: ai.tts + ai.tts_ivr,
      note: usage?.tts_chars
        ? `${usage.tts_chars.toLocaleString('en-IN')} characters spoken`
        : undefined,
    },
    { label: 'Greeting audio', value: ai.tts_greeting, note: 'Kept for the next calls' },
    { label: 'AI conversation', value: ai.llm },
    { label: 'Lead details', value: ai.extraction },
    { label: 'Call review', value: ai.review },
  ];
  const flat = aiCredits !== undefined;
  const charged = flat ? aiCredits : (charge?.subtotal ?? null);
  const margin =
    charged === null || telephony.pending
      ? null
      : charged - (flat ? cost.total_incl_gst : cost.total_excl_gst);
  return (
    <SectionCard
      className="h-auto"
      title="Real cost"
      description="Only the Super Admin sees this"
      flush
    >
      <dl className="divide-y divide-slate-100">
        {parts
          .filter((part) => part.value === null || part.value > 0)
          .map((part) => (
            <Row
              key={part.label}
              label={part.label}
              note={part.note}
              value={part.value === null ? '—' : inr(part.value)}
            />
          ))}
        <Row label="Cost before GST" value={inr(cost.total_excl_gst)} strong />
        <Row label={`Cost with ${cost.gst_percent}% GST`} value={inr(cost.total_incl_gst)} />
        {seconds ? (
          <Row label="Cost per minute talked" value={inr(cost.total_incl_gst / (seconds / 60))} />
        ) : null}
        {charged !== null ? (
          <Row
            label={flat ? 'Charged to the dealership' : 'Charged before GST'}
            note="1 Credit = ₹1"
            value={`${inr(charged)} = ${credits(charged)}`}
          />
        ) : null}
        {margin !== null ? (
          <Row
            label="Margin"
            value={
              charged ? `${inr(margin)} (${Math.round((margin / charged) * 100)}%)` : inr(margin)
            }
            strong
          />
        ) : null}
      </dl>
    </SectionCard>
  );
}
