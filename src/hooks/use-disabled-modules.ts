'use client';

import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

const empty = new Set<string>();

/**
 * Module keys turned off for the signed-in user's dealership, by the Super Admin (plan)
 * or by the Client Admin (Modules & Access). Changes
 * rarely, so it is cached for five minutes; a failure keeps every item visible, because
 * the page route enforces the same switch on the server.
 */
export function useDisabledModules(enabled: boolean) {
  const query = useQuery({
    queryKey: ['my-disabled-modules'],
    enabled,
    staleTime: 5 * 60_000,
    queryFn: async ({ signal }) => {
      const { data, error } = await createClient()
        .rpc('get_my_disabled_modules')
        .abortSignal(signal);
      if (error) throw error;
      return new Set(z.array(z.string()).parse(data ?? []));
    },
  });
  return query.data ?? empty;
}
