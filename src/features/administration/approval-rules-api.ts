import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { readRpc } from '@/lib/supabase/read-rpc';

export const discountRoles = [
  { key: 'sales_consultant', label: 'Sales Consultant' },
  { key: 'team_manager', label: 'Team Manager' },
  { key: 'showroom_manager', label: 'Sales Manager' },
  { key: 'gm_sales', label: 'GM' },
] as const;
const roleLimitsSchema = z.object({
  sales_consultant: z.coerce.number(),
  team_manager: z.coerce.number(),
  showroom_manager: z.coerce.number(),
  gm_sales: z.coerce.number(),
});
export type RoleLimits = z.infer<typeof roleLimitsSchema>;

const ruleSchema = z.object({
  id: z.uuid(),
  branch_id: z.uuid().nullable(),
  branch_name: z.string().nullable(),
  max_discount_percent: z.coerce.number().min(0).max(100),
  role_limits: roleLimitsSchema.nullable(),
  active: z.boolean(),
  version: z.coerce.number().int().positive(),
  updated_at: z.string(),
  updated_by_name: z.string().nullable(),
});
export type ApprovalRule = z.infer<typeof ruleSchema>;

const actionRuleSchema = z.object({
  type: z.enum(['BOOKING_CANCELLATION', 'LEAD_TRANSFER']),
  branch_id: z.uuid().nullable(),
  approver_role: z.string().nullable(),
  version: z.coerce.number(),
  updated_at: z.string(),
  updated_by_name: z.string().nullable(),
});
export type ActionRule = z.infer<typeof actionRuleSchema>;

const approvalRulesSchema = z.object({
  default_percent: z.coerce.number(),
  can_manage: z.boolean(),
  /** Set by the Business Owner; above these only the owner approves. */
  owner_limits: z
    .object({
      discount_over: z.coerce.number().nullable(),
      cancel_over: z.coerce.number().nullable(),
    })
    .nullish(),
  rules: z.array(ruleSchema),
  actions: z.array(actionRuleSchema),
  branches: z.array(z.object({ id: z.uuid(), name: z.string() })),
});
export type ApprovalRules = z.infer<typeof approvalRulesSchema>;

export const approvalRulesKey = ['approval-rules'] as const;

export async function fetchApprovalRules(signal?: AbortSignal): Promise<ApprovalRules> {
  const data = await readRpc(createClient().rpc('get_approval_rules'), signal);
  return approvalRulesSchema.parse(data);
}

export async function saveApprovalRule(input: {
  ruleId: string | null;
  expectedVersion: number | null;
  branchId: string | null;
  maxDiscountPercent: number;
  /** Rupee limits by role; null keeps the share of the price. */
  roleLimits: RoleLimits | null;
  active: boolean;
  requestId: string;
}) {
  const { data, error } = await createClient().rpc('save_approval_rule', {
    target_rule_id: input.ruleId,
    expected_version: input.expectedVersion,
    target_branch_id: input.branchId,
    target_max_discount_percent: input.maxDiscountPercent,
    target_active: input.active,
    target_request_id: input.requestId,
    target_role_limits: input.roleLimits,
  });
  if (error) throw error;
  return data;
}

export async function saveActionRule(input: {
  type: ActionRule['type'];
  branchId: string | null;
  approverRole: string | null;
  expectedVersion: number;
}) {
  const { error } = await createClient().rpc('save_action_approval_rule', {
    target_type: input.type,
    target_branch_id: input.branchId,
    target_approver_role: input.approverRole,
    target_expected_version: input.expectedVersion,
  });
  if (error) throw error;
}

export function approvalRuleErrorMessage(error: unknown) {
  const message =
    error instanceof Error ? error.message : String((error as { message?: string })?.message ?? '');
  if (message.includes('APPROVAL_RULE_VERSION_CONFLICT'))
    return 'Someone else changed this rule. Close the dialog and try again.';
  if (message.includes('INVALID_ROLE_LIMITS'))
    return 'Each role needs the same limit as the role below it, or a higher one.';
  if (message.includes('APPROVAL_RULE_ALREADY_EXISTS'))
    return 'That scope already has a rule. Edit the existing one instead.';
  if (message.includes('APPROVAL_RULES_MANAGE_REQUIRED'))
    return 'Only an organization-wide Client Admin can change approval rules.';
  return 'The rule was not saved. Check the limit and try again.';
}
