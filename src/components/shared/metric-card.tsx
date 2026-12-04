import Link from 'next/link';
import { TrendingDown, TrendingUp } from 'lucide-react';
import type { ComponentType } from 'react';
import { Card, CardContent } from '@/components/ui/card';
import { toneStyles, type Tone } from '@/features/dashboards/dashboard-tone';
import { cn } from '@/lib/utils';

export type MetricCardProps = {
  label: string;
  value: string | number;
  icon?: ComponentType<{ className?: string }>;
  /** A named accent, or raw Tailwind classes for the icon chip. */
  tone?: Tone | string;
  /** What the number means. Shown when there is no trend behind it. */
  caption?: string;
  /** A signed move, e.g. "+12%", with the direction it should be read in. */
  change?: string;
  trend?: 'up' | 'down' | 'neutral';
  href?: string;
  className?: string;
};

export function chipClass(tone: MetricCardProps['tone']) {
  if (!tone) return toneStyles.blue.icon;
  return tone in toneStyles ? toneStyles[tone as Tone].icon : tone;
}

/**
 * The KPI tile every workspace shares: a small icon chip beside the label, the
 * value centred underneath, and one line saying what it means. This is the
 * Telecaller and Sales Consultant tile, lifted out so the other roles read the
 * same way. Clickable when it has a destination.
 */
export function MetricCard({
  label,
  value,
  icon: Icon,
  tone,
  caption,
  change,
  trend = 'neutral',
  href,
  className,
}: MetricCardProps) {
  const TrendIcon = trend === 'down' ? TrendingDown : TrendingUp;
  const card = (
    <Card
      data-kpi
      className={cn(
        'h-full min-w-0 border-slate-200/90 shadow-none transition-all hover:-translate-y-0.5 hover:border-blue-200 hover:shadow-sm',
        href && 'group-hover:-translate-y-0.5 group-hover:border-blue-200 group-hover:shadow-sm',
        className,
      )}
    >
      <CardContent className="flex h-full flex-col p-4">
        <div className="flex min-h-8 items-center gap-2.5">
          {Icon ? (
            <span
              className={cn('grid size-8 shrink-0 place-items-center rounded-lg', chipClass(tone))}
            >
              <Icon className="size-4" />
            </span>
          ) : null}
          <p className="min-w-0 text-[11px] font-semibold leading-4 text-heading-soft">{label}</p>
        </div>
        <p className="mt-3 text-center text-[26px] font-bold leading-none tracking-tight tabular-nums text-heading">
          {value}
        </p>
        <div className="mt-auto pt-3">
          {change ? (
            <p
              className={cn(
                'flex flex-wrap items-center justify-center gap-1 text-[10px] font-semibold',
                trend === 'down'
                  ? 'text-rose-600'
                  : trend === 'up'
                    ? 'text-emerald-600'
                    : 'text-muted-foreground',
              )}
            >
              <TrendIcon className="size-3" /> {change}
              {caption ? (
                <span className="font-normal text-muted-foreground">{caption}</span>
              ) : null}
            </p>
          ) : (
            <p className="text-center text-[10px] font-normal text-muted-foreground">
              {caption ?? '\u00a0'}
            </p>
          )}
        </div>
      </CardContent>
    </Card>
  );
  return href ? (
    <Link
      href={href}
      className="group flex h-full min-w-0 flex-col rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
    >
      {card}
    </Link>
  ) : (
    card
  );
}
