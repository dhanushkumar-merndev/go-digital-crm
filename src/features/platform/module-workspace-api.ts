import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { PlatformActionError } from './platform-function';

const pageSize = 25;

const resultSchema = z.object({
  total: z.coerce.number().int().nonnegative(),
  kpis: z.object({
    total_modules: z.coerce.number().int().nonnegative(),
    active_modules: z.coerce.number().int().nonnegative(),
    inactive_modules: z.coerce.number().int().nonnegative(),
    plan_assignments: z.coerce.number().int().nonnegative(),
    enabled_entitlements: z.coerce.number().int().nonnegative(),
  }),
  records: z.array(
    z.object({
      id: z.uuid(),
      module_key: z.string().min(1),
      name: z.string().min(1),
      active: z.boolean(),
      plan_count: z.coerce.number().int().nonnegative(),
      tenant_count: z.coerce.number().int().nonnegative(),
      enabled_tenant_count: z.coerce.number().int().nonnegative(),
      usage_last_30_days: z.coerce.number().int().nonnegative(),
    }),
  ),
});

export type PlatformModuleWorkspace = z.infer<typeof resultSchema>;
export type ModuleStatusFilter = 'ALL' | 'ACTIVE' | 'INACTIVE';

export async function fetchPlatformModuleWorkspace(input: {
  page: number;
  search: string;
  status: ModuleStatusFilter;
  signal?: AbortSignal;
}) {
  const request = createClient().rpc('get_platform_module_workspace', {
    target_page: input.page,
    target_page_size: pageSize,
    target_search: input.search.trim().slice(0, 80) || null,
    target_status: input.status,
  });
  const { data, error } = await (input.signal ? request.abortSignal(input.signal) : request);
  if (error) throw error;
  return resultSchema.parse(data);
}

export async function setPlatformModuleActive(input: {
  moduleId: string;
  active: boolean;
  requestId: string;
}) {
  const { data, error } = await createClient().rpc('set_platform_module_active', {
    target_module_id: input.moduleId,
    target_active: input.active,
    target_request_id: input.requestId,
  });
  if (error) throw error;
  return z.object({ id: z.uuid(), active: z.boolean(), idempotent: z.boolean() }).parse(data);
}

const entitlementRowSchema = z.object({
  organization_id: z.uuid(),
  organization_name: z.string(),
  status: z.string(),
  plan_id: z.uuid().nullable(),
  plan_name: z.string().nullable(),
  module_id: z.uuid(),
  module_key: z.string(),
  module_name: z.string(),
  catalog_active: z.boolean(),
  enabled: z.boolean(),
  in_plan: z.boolean(),
  overridden: z.boolean(),
  valid_until: z.string().nullable(),
  usage_30_days: z.coerce.number().int().nonnegative(),
  updated_at: z.string().nullable(),
  updated_by: z.string().nullable(),
  override_reason: z.string().nullable(),
});
export type EntitlementRow = z.infer<typeof entitlementRowSchema>;

const entitlementPageSchema = z.object({
  total: z.coerce.number().int().nonnegative(),
  kpis: z.object({
    enabled: z.coerce.number().int().nonnegative(),
    overrides: z.coerce.number().int().nonnegative(),
    expiring_30_days: z.coerce.number().int().nonnegative(),
    without_plan: z.coerce.number().int().nonnegative(),
  }),
  rows: z.array(entitlementRowSchema),
});
export type EntitlementPage = z.infer<typeof entitlementPageSchema>;

export type EntitlementQuery = {
  search: string;
  moduleId: string | null;
  overridesOnly: boolean;
  page: number;
  pageSize: 25 | 50 | 100;
};

export async function fetchEntitlementPage(query: EntitlementQuery, signal?: AbortSignal) {
  const request = createClient().rpc('get_platform_entitlement_page', {
    target_search: query.search.trim().slice(0, 120) || null,
    target_module_id: query.moduleId,
    target_plan_id: null,
    target_overrides_only: query.overridesOnly,
    target_page: query.page,
    target_page_size: query.pageSize,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return entitlementPageSchema.parse(data);
}

/** One module on or off for one dealership. Audited with the reason. */
export async function setTenantModuleEntitlement(input: {
  organizationId: string;
  moduleId: string;
  enabled: boolean;
  validUntil: string | null;
  reason: string;
}) {
  const { data, error } = await createClient().rpc('set_tenant_module_entitlement', {
    target_organization_id: input.organizationId,
    target_module_id: input.moduleId,
    target_enabled: input.enabled,
    target_valid_until: input.validUntil,
    target_reason: input.reason,
    target_request_id: crypto.randomUUID(),
  });
  if (error) throw new PlatformActionError(error.message || 'ENTITLEMENT_UPDATE_FAILED');
  return z.object({ module_key: z.string(), enabled: z.boolean() }).parse(data);
}

export const entitlementErrorMessages: Record<string, string> = {
  INVALID_ENTITLEMENT: 'Enter a reason of at least 5 characters, and an end date in the future.',
  ORGANIZATION_NOT_FOUND: 'The dealership no longer exists.',
  MODULE_NOT_FOUND: 'The module no longer exists.',
  PLATFORM_MFA_REQUIRED: 'Verify your authenticator code again, then retry.',
};
