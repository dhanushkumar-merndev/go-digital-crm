'use client';

import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { Skeleton } from '@/components/ui/skeleton';
import { autoCallResultKey, fetchAutoCallResult } from './auto-call-api';
import { AutoCallSuggestions } from './auto-call-result-workspace';

/**
 * What the latest AI call on a lead picked up, shown on the lead itself (product decision
 * 2026-11-28). Nothing changes until the user switches a field on and applies it.
 */
export function LeadAiCallSuggestions({
  callId,
  role,
  onApplied,
}: {
  callId: string;
  role: string;
  onApplied: () => void;
}) {
  const result = useQuery({
    queryKey: autoCallResultKey(callId),
    queryFn: ({ signal }) => fetchAutoCallResult(callId, signal),
    staleTime: 60_000,
  });
  if (result.isPending) return <Skeleton className="h-24 rounded-lg" />;
  if (result.isError || !Object.keys(result.data.suggestions).length) return null;
  return (
    <div className="grid gap-2 border-t border-violet-200 pt-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-semibold text-slate-900">Picked up on the AI call</p>
        <Link
          href={`/${role}/calls/${callId}/auto-call`}
          className="text-xs font-medium text-blue-600 hover:text-blue-700"
        >
          Open call
        </Link>
      </div>
      <p className="text-xs text-muted-foreground">
        Check each value against the call, then apply the ones that are right.
      </p>
      <AutoCallSuggestions callId={callId} data={result.data} onApplied={onApplied} />
    </div>
  );
}
