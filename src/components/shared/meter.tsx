import Link from 'next/link';
import type { ComponentType, ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { Progress } from '@/components/ui/progress';
import { cn } from '@/lib/utils';
import { formatNumber } from '@/lib/format';

export type MeterTone = 'good' | 'warn' | 'bad' | 'info' | 'muted';

const barTone: Record<MeterTone, string> = {
  good: 'bg-emerald-500',
  warn: 'bg-amber-500',
  bad: 'bg-rose-500',
  info: 'bg-primary',
  muted: 'bg-slate-400',
};
const textTone: Record<MeterTone, string> = {
  good: 'text-emerald-700',
  warn: 'text-amber-700',
  bad: 'text-rose-700',
  info: 'text-primary',
  muted: 'text-muted-foreground',
};
const softTone: Record<MeterTone, string> = {
  good: 'bg-emerald-50 text-emerald-600',
  warn: 'bg-amber-50 text-amber-600',
  bad: 'bg-rose-50 text-rose-600',
  info: 'bg-blue-50 text-blue-600',
  muted: 'bg-slate-100 text-slate-500',
};

/** Green from 90%, amber from 60%, red below: for "how much of this is done right". */
export function healthTone(part: number, whole: number): MeterTone {
  if (whole <= 0) return 'muted';
  const ratio = part / whole;
  return ratio >= 0.9 ? 'good' : ratio >= 0.6 ? 'warn' : 'bad';
}

function percent(part: number, whole: number) {
  return whole > 0 ? Math.max(0, Math.min(100, Math.round((part / whole) * 100))) : 0;
}

/**
 * One labelled bar: "MFA coverage · 3 of 4 · 75%". The whole row links to the list behind it
 * when `href` is set, so a red bar is one click from the fix.
 */
export function Meter({
  label,
  part,
  whole,
  tone,
  icon: Icon,
  detail,
  href,
  onSelect,
  valueText,
}: {
  label: string;
  part: number;
  whole: number;
  tone?: MeterTone;
  icon?: ComponentType<{ className?: string }>;
  detail?: ReactNode;
  href?: string;
  /** Instead of a link, e.g. to set a filter on the same page. */
  onSelect?: () => void;
  /** Replaces "3 of 4" when a ratio reads badly, e.g. Credits. */
  valueText?: string;
}) {
  const resolved = tone ?? healthTone(part, whole);
  const value = percent(part, whole);
  const body = (
    <div className="flex items-center gap-3">
      {Icon ? (
        <span
          className={cn('grid size-9 shrink-0 place-items-center rounded-lg', softTone[resolved])}
        >
          <Icon className="size-4" />
        </span>
      ) : null}
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex items-baseline justify-between gap-2">
          <p className="truncate text-sm font-medium">{label}</p>
          <p className="shrink-0 text-xs text-muted-foreground">
            {valueText ?? `${formatNumber(part)} of ${formatNumber(whole)}`}
            <span className={cn('ml-2 font-semibold', textTone[resolved])}>
              {whole > 0 ? `${value}%` : '—'}
            </span>
          </p>
        </div>
        <Progress value={value} className="h-2" indicatorClassName={barTone[resolved]} />
        {detail ? <p className="text-xs text-muted-foreground">{detail}</p> : null}
      </div>
      {href || onSelect ? <ChevronRight className="size-4 shrink-0 text-muted-foreground" /> : null}
    </div>
  );
  const interactive =
    '-mx-2 block w-[calc(100%+1rem)] rounded-lg p-2 text-left transition-colors hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none';
  if (onSelect)
    return (
      <button type="button" className={interactive} onClick={onSelect}>
        {body}
      </button>
    );
  return href ? (
    <Link href={href} className={interactive}>
      {body}
    </Link>
  ) : (
    <div className="p-2 -mx-2">{body}</div>
  );
}

export type Segment = {
  label: string;
  value: number;
  tone: MeterTone;
  href?: string;
  onSelect?: () => void;
  /** Marks the segment whose filter is applied. */
  active?: boolean;
};

/**
 * A stacked bar with a clickable legend: how a whole splits into states at a glance
 * (active, invited, locked, disabled), with the exact count beside each colour.
 */
export function SegmentBar({ segments, className }: { segments: Segment[]; className?: string }) {
  const total = segments.reduce((sum, segment) => sum + segment.value, 0);
  return (
    <div className={cn('space-y-3', className)}>
      <div
        className="flex h-3 w-full overflow-hidden rounded-full bg-slate-100"
        role="img"
        aria-label={segments.map((segment) => `${segment.label} ${segment.value}`).join(', ')}
      >
        {segments
          .filter((segment) => segment.value > 0)
          .map((segment) => (
            <div
              key={segment.label}
              className={cn('h-full', barTone[segment.tone])}
              style={{ width: `${(segment.value / Math.max(total, 1)) * 100}%` }}
              title={`${segment.label}: ${segment.value}`}
            />
          ))}
      </div>
      <div className="flex flex-wrap gap-x-5 gap-y-2">
        {segments.map((segment) => {
          const content = (
            <>
              <span className={cn('size-2.5 rounded-full', barTone[segment.tone])} />
              <span className="text-muted-foreground">{segment.label}</span>
              <span className="font-semibold tabular-nums">{formatNumber(segment.value)}</span>
            </>
          );
          if (segment.onSelect)
            return (
              <button
                key={segment.label}
                type="button"
                aria-pressed={segment.active}
                className={cn(
                  'flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors hover:bg-muted',
                  segment.active ? 'border-primary bg-primary/5' : 'border-transparent',
                )}
                onClick={segment.onSelect}
              >
                {content}
              </button>
            );
          return segment.href ? (
            <Link
              key={segment.label}
              href={segment.href}
              className="flex items-center gap-1.5 rounded text-xs hover:underline"
            >
              {content}
            </Link>
          ) : (
            <span key={segment.label} className="flex items-center gap-1.5 text-xs">
              {content}
            </span>
          );
        })}
      </div>
    </div>
  );
}

/** A ring score (0-100) with its label inside: one number that sums a card of meters. */
export function ScoreRing({
  score,
  label,
  size = 112,
}: {
  score: number;
  label: string;
  size?: number;
}) {
  const value = Math.max(0, Math.min(100, Math.round(score)));
  const tone = value >= 90 ? '#10b981' : value >= 60 ? '#f59e0b' : '#f43f5e';
  return (
    <div
      className="relative grid shrink-0 place-items-center rounded-full"
      style={{
        width: size,
        height: size,
        background: `conic-gradient(${tone} ${value * 3.6}deg, #e2e8f0 0deg)`,
      }}
      role="img"
      aria-label={`${label}: ${value} out of 100`}
    >
      <div
        className="grid place-items-center rounded-full bg-card"
        style={{ width: size - 18, height: size - 18 }}
      >
        <div className="text-center leading-tight">
          <p className="text-2xl font-bold tabular-nums text-heading">{value}</p>
          <p className="text-[11px] font-medium text-muted-foreground">{label}</p>
        </div>
      </div>
    </div>
  );
}
