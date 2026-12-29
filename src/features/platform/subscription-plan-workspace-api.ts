import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { PlatformActionError } from './platform-function';

const moduleSchema = z.object({
  id: z.uuid(),
  module_key: z.string(),
  name: z.string(),
  active: z.boolean(),
});
const resultSchema = z.object({
  kpis: z.object({
    total_plans: z.coerce.number().int().nonnegative(),
    active_plans: z.coerce.number().int().nonnegative(),
    module_assignments: z.coerce.number().int().nonnegative(),
    active_modules: z.coerce.number().int().nonnegative(),
    tenants_without_plan: z.coerce.number().int().nonnegative(),
  }),
  available_modules: z.array(moduleSchema),
  plans: z.array(
    z.object({
      id: z.uuid(),
      name: z.string().min(2),
      active: z.boolean(),
      created_at: z.string(),
      description: z.string().nullable(),
      max_users: z.number().int().nullable(),
      max_branches: z.number().int().nullable(),
      storage_limit_gb: z.number().int().nullable(),
      monthly_credit_allowance: z.coerce.number().int().nullable(),
      integration_limit: z.number().int().nullable(),
      report_limit: z.number().int().nullable(),
      support_level: z.enum(['STANDARD', 'PRIORITY', 'DEDICATED']),
      price_monthly_inr: z.coerce.number().nullable(),
      price_yearly_inr: z.coerce.number().nullable(),
      tenant_count: z.coerce.number().int().nonnegative(),
      modules: z.array(moduleSchema.extend({ limits: z.record(z.string(), z.unknown()) })),
    }),
  ),
});

export type SubscriptionPlanWorkspace = z.infer<typeof resultSchema>;
export type SubscriptionPlan = SubscriptionPlanWorkspace['plans'][number];

export async function fetchSubscriptionPlanWorkspace(signal?: AbortSignal) {
  const request = createClient().rpc('get_platform_subscription_plan_workspace');
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return resultSchema.parse(data);
}

/** The limits a plan carries. Empty means "no limit". */
export const planLimitFields = [
  { key: 'max_users', label: 'Users', unit: '' },
  { key: 'max_branches', label: 'Branches', unit: '' },
  { key: 'storage_limit_gb', label: 'Storage', unit: 'GB' },
  { key: 'monthly_credit_allowance', label: 'Credits / month', unit: '' },
  { key: 'integration_limit', label: 'Integrations', unit: '' },
  { key: 'report_limit', label: 'Reports / month', unit: '' },
] as const;
/** What a dealership pays, in rupees. Empty means no price set yet. */
export const planPriceFields = [
  { key: 'price_monthly_inr', label: 'Price / month (₹)' },
  { key: 'price_yearly_inr', label: 'Price / year (₹)' },
] as const;
export type PlanPriceKey = (typeof planPriceFields)[number]['key'];
export type PlanLimitKey = (typeof planLimitFields)[number]['key'];
export type PlanDetails = Partial<Record<PlanLimitKey | PlanPriceKey, number | null>> & {
  description?: string | null;
  support_level?: 'STANDARD' | 'PRIORITY' | 'DEDICATED';
};

export const supportLevelLabels = {
  STANDARD: 'Standard support',
  PRIORITY: 'Priority support',
  DEDICATED: 'Dedicated manager',
} as const;

export function planDetailsOf(plan: SubscriptionPlan): PlanDetails {
  return {
    description: plan.description,
    support_level: plan.support_level,
    max_users: plan.max_users,
    max_branches: plan.max_branches,
    storage_limit_gb: plan.storage_limit_gb,
    monthly_credit_allowance: plan.monthly_credit_allowance,
    integration_limit: plan.integration_limit,
    report_limit: plan.report_limit,
    price_monthly_inr: plan.price_monthly_inr,
    price_yearly_inr: plan.price_yearly_inr,
  };
}

export async function saveSubscriptionPlan(input: {
  planId: string | null;
  name: string;
  active: boolean;
  moduleIds: string[];
  requestId: string;
  details: PlanDetails;
}) {
  const { data, error } = await createClient().rpc('save_platform_subscription_plan', {
    target_plan_id: input.planId,
    target_name: input.name,
    target_active: input.active,
    target_module_ids: input.moduleIds,
    target_request_id: input.requestId,
    target_details: input.details,
  });
  if (error) throw error;
  return z
    .object({ id: z.uuid(), name: z.string(), active: z.boolean(), replayed: z.boolean() })
    .parse(data);
}

/** Moves a dealership to a plan, optionally copying the plan's modules. Audited. */
export async function assignTenantPlan(input: {
  organizationId: string;
  planId: string;
  applyModules: boolean;
  reason: string;
}) {
  const { data, error } = await createClient().rpc('assign_tenant_plan', {
    target_organization_id: input.organizationId,
    target_plan_id: input.planId,
    target_apply_modules: input.applyModules,
    target_reason: input.reason,
    target_request_id: crypto.randomUUID(),
  });
  if (error) throw new PlatformActionError(error.message || 'PLAN_ASSIGN_FAILED');
  return z.object({ plan: z.string(), modules_changed: z.coerce.number().int() }).parse(data);
}

export const planAssignErrorMessages: Record<string, string> = {
  PLAN_NOT_FOUND: 'That plan is inactive or no longer exists.',
  ORGANIZATION_NOT_FOUND: 'The dealership no longer exists.',
  REASON_REQUIRED: 'Enter a reason of at least 5 characters.',
  PLATFORM_MFA_REQUIRED: 'Verify your authenticator code again, then retry.',
};
