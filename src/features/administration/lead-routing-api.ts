import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

const ruleSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  branch_id: z.uuid().nullable(),
  branch_name: z.string().nullable(),
  source: z.string().nullable(),
  campaign_contains: z.string().nullable(),
  model_contains: z.string().nullable(),
  team_id: z.uuid(),
  team_name: z.string(),
  team_branch_name: z.string(),
  team_ready: z.boolean(),
  active: z.boolean(),
  version: z.coerce.number(),
});
const routingSchema = z.object({
  all_branches: z.boolean(),
  rules: z.array(ruleSchema),
  branches: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      default_team_id: z.uuid().nullable(),
      intake_team_id: z.uuid().nullable(),
    }),
  ),
  teams: z.array(z.object({ id: z.uuid(), name: z.string(), branch_id: z.uuid() })),
  without_team: z.coerce.number(),
});
const testSchema = z.object({
  reason: z.string().nullable(),
  rule_name: z.string().nullable(),
  team_name: z.string().nullable(),
  branch_name: z.string().nullable(),
  mode: z.string().nullable(),
  people: z.coerce.number(),
});
export type LeadRouting = z.infer<typeof routingSchema>;
export type LeadRoutingRule = z.infer<typeof ruleSchema>;
export type LeadRoutingTest = z.infer<typeof testSchema>;
export type LeadRoutingRuleInput = {
  name: string;
  branch_id: string | null;
  source: string | null;
  campaign_contains: string | null;
  model_contains: string | null;
  team_id: string;
  active: boolean;
};

export const leadRoutingKey = ['lead-routing'] as const;

async function call(name: string, args?: Record<string, unknown>) {
  const { data, error } = await createClient().rpc(name, args);
  if (error) throw error;
  return data as unknown;
}

export async function fetchLeadRouting(signal: AbortSignal) {
  const { data, error } = await createClient().rpc('get_lead_routing').abortSignal(signal);
  if (error) throw error;
  return routingSchema.parse(data);
}

export const saveRoutingRule = (
  rule: LeadRoutingRule | null,
  payload: LeadRoutingRuleInput,
  requestId: string,
) =>
  call('save_lead_routing_rule', {
    target_rule_id: rule?.id ?? null,
    target_expected_version: rule?.version ?? null,
    target_payload: payload,
    target_request_id: requestId,
  });

export const deleteRoutingRule = (id: string) =>
  call('delete_lead_routing_rule', { target_rule_id: id });

export const moveRoutingRule = (id: string, up: boolean) =>
  call('move_lead_routing_rule', { target_rule_id: id, move_up: up });

export const setBranchDefaultTeam = (branchId: string, teamId: string | null) =>
  call('set_branch_default_team', { target_branch_id: branchId, target_team_id: teamId });

export async function testLeadRouting(input: {
  branchId: string;
  source: string;
  campaign: string;
  model: string;
}) {
  return testSchema.parse(
    await call('test_lead_routing', {
      target_branch_id: input.branchId,
      target_source: input.source,
      target_campaign: input.campaign.trim() || null,
      target_model: input.model.trim() || null,
    }),
  );
}

/** Routes waiting leads without a team, a batch at a time, until none can be moved. */
export async function routeWaitingLeads(onProgress: (moved: number) => void) {
  let total = 0;
  for (let round = 0; round < 200; round += 1) {
    const batch = z
      .object({ moved: z.coerce.number() })
      .parse(await call('route_leads_without_team', { target_batch: 100 }));
    if (batch.moved === 0) break;
    total += batch.moved;
    onProgress(total);
  }
  return total;
}
