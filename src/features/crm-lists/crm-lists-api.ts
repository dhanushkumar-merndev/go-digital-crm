import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { createClient } from '@/lib/supabase/client';

export type CrmListKey = 'LOST_REASONS' | 'FOLLOWUP_REASONS';
const listSchema = z.object({ options: z.array(z.string()).min(1), version: z.coerce.number() });
const listsSchema = z.object({
  lists: z.object({ LOST_REASONS: listSchema, FOLLOWUP_REASONS: listSchema }),
  sources_off: z.array(z.string()),
});
export type CrmLists = z.infer<typeof listsSchema>;

export const crmListsKey = ['crm-lists'] as const;

/** The built-in lists, used until the dealership's own are loaded. */
export const builtInLists: CrmLists = {
  lists: {
    LOST_REASONS: {
      options: [
        'Price',
        'Chose Competitor',
        'Budget',
        'Feature Missing',
        'Finance Issue',
        'Delivery Delay',
        'Stock Unavailable',
        'No Response',
        'Service Concern',
        'Other',
      ],
      version: 0,
    },
    FOLLOWUP_REASONS: { options: ['Customer Callback', 'General Follow-up'], version: 0 },
  },
  sources_off: [],
};

export function useCrmListsQuery() {
  const session = useWorkspaceSession();
  return useQuery({
    queryKey: [...crmListsKey, ...workspaceQueryScope(session)],
    queryFn: async ({ signal }) => {
      const { data, error } = await createClient().rpc('get_crm_lists').abortSignal(signal);
      if (error) throw error;
      return listsSchema.parse(data);
    },
    staleTime: 5 * 60_000,
  });
}

/** The dealership's reasons and switched-off lead sources, for the forms that pick from them. */
export function useCrmLists() {
  return useCrmListsQuery().data ?? builtInLists;
}

export async function saveCrmList(key: CrmListKey, options: string[], version: number) {
  const { error } = await createClient().rpc('save_crm_list', {
    target_key: key,
    target_options: options,
    target_expected_version: version,
  });
  if (error) throw error;
}

const sourcesSchema = z.array(
  z.object({
    source: z.string(),
    active: z.boolean(),
    leads_30_days: z.coerce.number(),
    from_connection_30_days: z.coerce.number(),
    last_lead_at: z.string().nullable(),
  }),
);
export const leadSourceSettingsKey = ['lead-source-settings'] as const;

export async function fetchLeadSourceSettings(signal: AbortSignal) {
  const { data, error } = await createClient().rpc('get_lead_source_settings').abortSignal(signal);
  if (error) throw error;
  return sourcesSchema.parse(data);
}

export async function setLeadSourceActive(source: string, active: boolean) {
  const { error } = await createClient().rpc('set_lead_source_active', {
    target_source: source,
    target_active: active,
  });
  if (error) throw error;
}
