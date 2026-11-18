'use client';

import { useQuery } from '@tanstack/react-query';
import { voiceGet } from './voice-api';

/** One voice-server read, cached under `['voice', path]` so writes can invalidate by path. */
export function useVoice<T>(path: string | null, refetchMs?: number) {
  return useQuery({
    queryKey: ['voice', path],
    queryFn: ({ signal }) => voiceGet<T>(path!, signal),
    enabled: Boolean(path),
    staleTime: refetchMs ? 0 : 60_000,
    refetchInterval: refetchMs,
    placeholderData: (previous) => previous,
  });
}

export const inr = (value: number | null | undefined) =>
  value == null
    ? '—'
    : new Intl.NumberFormat('en-IN', {
        style: 'currency',
        currency: 'INR',
        maximumFractionDigits: 2,
      }).format(value);

export const duration = (seconds: number | null | undefined) =>
  seconds == null ? '—' : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;

export const when = (iso: string | null | undefined) =>
  iso
    ? new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' }).format(
        new Date(iso),
      )
    : '—';
