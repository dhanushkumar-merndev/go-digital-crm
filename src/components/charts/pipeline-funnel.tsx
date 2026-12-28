'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { EChart } from './e-chart';

export type PipelineFunnelStage = {
  name: string;
  value: number;
  /** Optional: the stage's row in the table opens this filtered list. */
  href?: string;
};

/**
 * Light-to-deep gradient for each band, the look of the Sales Consultant's
 * "Sales pipeline funnel" (product decision 2026-12-10: every funnel uses it).
 * The last band is always green, so the final stage reads as the win.
 */
const RAMP: [string, string][] = [
  ['#60a5fa', '#4f46e5'],
  ['#22d3ee', '#0284c7'],
  ['#c084fc', '#7c3aed'],
  ['#f472b6', '#e11d48'],
  ['#fbbf24', '#ea580c'],
  ['#2dd4bf', '#0d9488'],
];
const FINAL: [string, string] = ['#34d399', '#059669'];

export function funnelGradients(count: number): [string, string][] {
  return Array.from({ length: count }, (_, index) =>
    index === count - 1 && count > 1 ? FINAL : RAMP[index % RAMP.length]!,
  );
}

/**
 * The CRM's one funnel: tapering gradient bands with each stage's count inside,
 * and beside them a stage table (dot, count, share of the first stage). In a
 * narrow card the table moves under the bands.
 */
export function PipelineFunnel({
  stages,
  valueLabel = 'Count',
  shareLabel,
  footer,
  chartClassName = 'h-[235px]',
  className,
}: {
  stages: PipelineFunnelStage[];
  /** Column header for the counts, e.g. "Leads". */
  valueLabel?: string;
  /** Column header for the share; defaults to "of <first stage>". */
  shareLabel?: string;
  /** A line under the table, e.g. "55 lost along the way". */
  footer?: ReactNode;
  chartClassName?: string;
  className?: string;
}) {
  const gradients = funnelGradients(stages.length);
  const first = stages[0]?.value ?? 0;
  const share = shareLabel ?? `of ${(stages[0]?.name ?? 'first').toLowerCase()}`;
  return (
    <div className={cn('@container w-full', className)}>
      <div className="flex flex-col gap-3 @lg:flex-row">
        <EChart
          kind="funnel"
          funnelMode="staged"
          funnelStages={stages.length}
          data={stages.map((stage) => ({ name: stage.name, value: stage.value }))}
          gradients={gradients}
          className={cn('min-w-0 @lg:flex-1', chartClassName)}
        />
        <div className="flex w-full shrink-0 flex-col justify-center text-[11px] @lg:w-52">
          <div className="flex items-center justify-between border-b pb-1.5 text-[10px] font-medium text-muted-foreground">
            <span>Stage</span>
            <span>
              {valueLabel} · {share}
            </span>
          </div>
          {stages.map((stage, index) => {
            const row =
              'flex items-center justify-between gap-2 border-b border-slate-100 py-2 last:border-0';
            const body = (
              <>
                <span className="flex min-w-0 items-center gap-2">
                  <span
                    className="size-2 shrink-0 rounded-full"
                    style={{ backgroundColor: gradients[index]![1] }}
                  />
                  <span className="truncate font-medium text-heading-soft" title={stage.name}>
                    {stage.name}
                  </span>
                </span>
                <span className="shrink-0 text-right">
                  <span className="font-semibold text-heading">
                    {stage.value.toLocaleString('en-IN')}
                  </span>
                  <span className="ml-1 text-[10px] text-muted-foreground">
                    {first ? Math.round((stage.value / first) * 100) : 0}%
                  </span>
                </span>
              </>
            );
            return stage.href ? (
              <Link
                key={stage.name}
                href={stage.href}
                className={cn(row, '-mx-2 rounded-md px-2 transition-colors hover:bg-slate-50')}
              >
                {body}
              </Link>
            ) : (
              <div key={stage.name} className={row}>
                {body}
              </div>
            );
          })}
          {footer ? <p className="pt-2 text-[10px] text-muted-foreground">{footer}</p> : null}
        </div>
      </div>
    </div>
  );
}
