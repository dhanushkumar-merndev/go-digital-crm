'use client';

import { Star, TriangleAlert } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

/**
 * How the caller behaved on a call, as the voice server rated it from the transcript:
 * 1-5 stars, and 1-2 means abusive language (flagged). Not shown when the call was not
 * rated (too short, no speech).
 */
export function CallerStars({
  rating,
  reason,
  compact = false,
}: {
  rating: number | null | undefined;
  reason?: string | null;
  compact?: boolean;
}) {
  if (rating == null) return <span className="text-muted-foreground">—</span>;
  const flagged = rating <= 2;
  const stars = (
    <span
      className="inline-flex items-center gap-1"
      aria-label={`Caller behaviour ${rating} of 5${flagged ? ', flagged as abusive' : ''}`}
    >
      <span className="inline-flex" aria-hidden>
        {[1, 2, 3, 4, 5].map((position) => (
          <Star
            key={position}
            className={cn(
              'size-3.5',
              position <= rating
                ? flagged
                  ? 'fill-rose-500 text-rose-500'
                  : 'fill-amber-400 text-amber-400'
                : 'text-muted-foreground/40',
            )}
          />
        ))}
      </span>
      {flagged && !compact ? (
        <Badge variant="destructive" className="gap-1">
          <TriangleAlert className="size-3" /> Abusive
        </Badge>
      ) : null}
    </span>
  );
  if (!reason) return stars;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="cursor-help">{stars}</span>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs">{reason}</TooltipContent>
    </Tooltip>
  );
}
