'use client';
import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { Coins } from 'lucide-react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { createClient } from '@/lib/supabase/client';
import { headerChipClass } from './header-chip';

export function HeaderCreditBalance() {
  const session = useWorkspaceSession();
  const query = useQuery({
    queryKey: ['header-credit-balance', ...workspaceQueryScope(session)],
    enabled: Boolean(session?.organizationId),
    staleTime: 60_000,
    refetchInterval: 60_000,
    queryFn: async ({ signal }) => {
      const { data, error } = await createClient().rpc('get_my_credit_balance').abortSignal(signal);
      if (error) throw error;
      // One Credits wallet since 202612040001; `ai` is the older name of the same number.
      const parsed = z
        .object({ credits: z.coerce.number().optional(), ai: z.coerce.number() })
        .parse(data);
      return parsed.credits ?? parsed.ai;
    },
  });
  if (!session?.organizationId) return null;
  return (
    <span
      className={`${headerChipClass} whitespace-nowrap`}
      title={
        query.isError
          ? 'Credit balance unavailable'
          : `Credits: ${query.data ?? '…'} (1 Credit = ₹1) for AI, platform email and live tracking`
      }
    >
      <Coins className="size-3.5 shrink-0 text-blue-600" />
      {query.isError ? '—' : (query.data?.toLocaleString('en-IN') ?? '…')} Credits
    </span>
  );
}
