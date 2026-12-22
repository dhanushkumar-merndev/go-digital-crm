'use client';

import { EChart } from '@/components/charts/e-chart';
import { SectionCard } from '@/components/shared/section-card';
import type { CallDetail, LatencyFigure } from './voice-types';

const seconds = (value: number | null) => (value === null ? '—' : `${(value / 1000).toFixed(1)} s`);

/** How fast the AI agent answered on a call. Super Admin only: it is for tuning, not for sales. */
export function CallSpeedCard({ latency }: { latency: CallDetail['latency'] }) {
  if (!latency?.turns) return null;
  const rows: Array<[string, LatencyFigure]> = [
    ['Customer stops, agent speaks', latency.voice_to_voice_ms],
    ['Hearing the words', latency.stt_final_ms],
    ['Thinking of the answer', latency.llm_first_token_ms],
    ['Starting the voice', latency.tts_first_byte_ms],
  ];
  return (
    <SectionCard
      className="h-auto"
      title="Response time"
      description="Usual, and the slowest 1 in 20"
      flush
    >
      <dl className="divide-y divide-slate-100">
        {rows.map(([label, figure]) => (
          <div key={label} className="flex justify-between gap-4 px-4 py-2 text-sm">
            <dt className="text-heading-soft">{label}</dt>
            <dd className="tabular-nums text-heading">
              {seconds(figure.p50)}{' '}
              <span className="text-xs text-muted-foreground">· {seconds(figure.p95)}</span>
            </dd>
          </div>
        ))}
      </dl>
      <div className="border-t p-3">
        <EChart
          kind="line"
          className="h-44"
          data={latency.per_turn
            .filter((turn) => turn.first_audio_sent_ms !== null)
            .map((turn, index) => ({
              name: String(index + 1),
              value: Math.round((turn.first_audio_sent_ms as number) / 100) / 10,
            }))}
          seriesNames={['Seconds to answer', '']}
          hideLegend
        />
      </div>
    </SectionCard>
  );
}
