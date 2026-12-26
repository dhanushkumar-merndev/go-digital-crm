import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { createClient } from '@/lib/supabase/client';

/** The standard results every report counts by. A dealership's own outcome files under one. */
export const standardOutcomes = [
  { value: 'CONNECTED', label: 'Connected' },
  { value: 'NO_ANSWER', label: 'No answer' },
  { value: 'BUSY', label: 'Busy' },
  { value: 'SWITCHED_OFF', label: 'Switched off' },
  { value: 'CALLBACK_REQUIRED', label: 'Callback required' },
  { value: 'WRONG_NUMBER', label: 'Wrong number' },
  { value: 'OTHER', label: 'Other' },
] as const;
export type StandardOutcome = (typeof standardOutcomes)[number]['value'];

const outcomesSchema = z.object({
  options: z
    .array(
      z.object({
        label: z.string(),
        counts_as: z.enum(standardOutcomes.map((option) => option.value)),
      }),
    )
    .min(1),
  version: z.coerce.number(),
});
export type CallOutcome = z.infer<typeof outcomesSchema>['options'][number];

export const callOutcomesKey = ['call-outcomes'] as const;

export const builtInOutcomes: CallOutcome[] = standardOutcomes.map((option) => ({
  label: option.label,
  counts_as: option.value,
}));

export function useCallOutcomesQuery() {
  const session = useWorkspaceSession();
  return useQuery({
    queryKey: [...callOutcomesKey, ...workspaceQueryScope(session)],
    queryFn: async ({ signal }) => {
      const { data, error } = await createClient().rpc('get_call_outcomes').abortSignal(signal);
      if (error) throw error;
      return outcomesSchema.parse(data);
    },
    staleTime: 5 * 60_000,
  });
}

export async function saveCallOutcomes(options: CallOutcome[], version: number) {
  const { error } = await createClient().rpc('save_call_outcomes', {
    target_options: options,
    target_expected_version: version,
  });
  if (error) throw error;
}
