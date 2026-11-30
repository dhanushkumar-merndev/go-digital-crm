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
      return z.object({ ai: z.coerce.number(), tracking: z.coerce.number() }).parse(data);
    },
  });
  if (!session?.organizationId) return null;
  return (
    <span
      className={`${headerChipClass} whitespace-nowrap`}
      title={
        query.isError
          ? 'Credit balance unavailable'
          : 'Organization balance · AI ' +
            (query.data?.ai ?? '…') +
            ' · Tracking ' +
            (query.data?.tracking ?? '…')
      }
    >
      <Coins className="size-3.5 shrink-0 text-blue-600" />
      AI {query.isError ? '—' : (query.data?.ai.toLocaleString('en-IN') ?? '…')}
    </span>
  );
}
