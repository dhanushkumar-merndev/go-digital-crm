'use client';

import { RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { cn } from '@/lib/utils';

/**
 * The refresh arrow. While `spinning` it turns, and it always finishes the turn it is on,
 * so a reload that answers in 100 ms still shows one smooth rotation instead of a flicker
 * nobody sees (manual QA 2026-11-26).
 */
export function RefreshIcon({ spinning, className }: { spinning: boolean; className?: string }) {
  const [turning, setTurning] = useState(spinning);
  if (spinning && !turning) setTurning(true);
  return (
    <RefreshCw
      aria-hidden
      className={cn(className, turning && 'animate-spin [animation-duration:800ms]')}
      onAnimationIteration={() => {
        if (!spinning) setTurning(false);
      }}
    />
  );
}
