import { z } from 'zod';
import { fetchCachedAggregate } from '@/lib/query/cached-dashboard-api';
import { createClient } from '@/lib/supabase/client';

/** Also re-checks the copy kept in the browser before it is shown. */
export const businessOperationsSchema = z.object({
  closed_statuses: z.array(z.string()),
  departments: z.array(
    z.object({
      department: z.string(),
      total: z.coerce.number().int().nonnegative(),
      open: z.coerce.number().int().nonnegative(),
      statuses: z
        .array(z.object({ status: z.string(), count: z.coerce.number().int().nonnegative() }))
        .nullable()
        .transform((value) => value ?? []),
    }),
  ),
});

export const businessOperationsKey = ['business-operations-overview'] as const;

export async function fetchBusinessOperationsOverview(signal?: AbortSignal) {
  return fetchCachedAggregate({
    resource: 'business-operations-overview',
    schema: businessOperationsSchema,
    signal,
    direct: async () => {
      const request = createClient().rpc('get_business_operations_overview');
      const { data, error } = await (signal ? request.abortSignal(signal) : request);
      if (error) throw error;
      return businessOperationsSchema.parse(data);
    },
  });
}
