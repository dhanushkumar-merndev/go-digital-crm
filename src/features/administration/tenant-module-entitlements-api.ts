import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

export const moduleAccessLevels = ['NONE', 'VIEW', 'MANAGE'] as const;
export type ModuleAccessLevel = (typeof moduleAccessLevels)[number];

const moduleSchema = z.object({
  module_key: z.string().min(1),
  name: z.string().min(1),
  status: z.enum(['ENABLED', 'TURNED_OFF', 'DISABLED', 'EXPIRED', 'NOT_CONFIGURED']),
  platform_enabled: z.boolean(),
  valid_until: z.string().nullable(),
  users_with_access: z.coerce.number().int().nonnegative(),
  branches: z.coerce.number().int().nonnegative(),
  usage_last_30_days: z.coerce.number().nonnegative(),
  roles: z.array(
    z.object({
      role_id: z.uuid(),
      level: z.enum(['NONE', 'VIEW', 'MANAGE', 'PARTIAL']),
    }),
  ),
});
const workspaceSchema = z.object({
  modules: z.array(moduleSchema),
  roles: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      role_key: z.string(),
      system_role: z.boolean(),
      authority_level: z.coerce.number().int(),
      can_edit: z.boolean(),
    }),
  ),
  grantable_permission_ids: z.array(z.uuid()),
});

export type TenantModuleAccess = z.infer<typeof workspaceSchema>;
export type TenantModule = z.infer<typeof moduleSchema>;

/** Modules this dealership has, their switch, and each role's access level (§54.6 §43-45). */
export async function fetchTenantModuleAccess(signal?: AbortSignal) {
  const request = createClient().rpc('get_tenant_module_access');
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return workspaceSchema.parse(data);
}

const errors: Record<string, string> = {
  MODULE_NOT_ENTITLED:
    'This module is not part of your plan. Ask Go Digital Marketing to enable it.',
  SYSTEM_ROLE_PERMISSIONS_IMMUTABLE:
    'Built-in roles keep their preset permissions. Clone the role as a custom role and change that.',
  ROLE_PERMISSION_AUTHORITY_CEILING_EXCEEDED: 'You can only change roles below your own authority.',
  PERMISSION_DELEGATION_CEILING_EXCEEDED:
    'That level includes permissions you do not hold yourself, so you cannot grant them.',
  INVALID_MODULE_ACCESS: 'Choose no access, view or manage.',
  INVALID_MODULE_SWITCH: 'Give a reason of at least 5 characters.',
  TENANT_CONFIGURATION_ACCESS_REQUIRED:
    'Only an organization-wide administrator with MFA can change modules.',
};

function failure(error: { message: string } | null, fallback: string) {
  if (error) throw new Error(errors[error.message] ?? fallback);
}

/** Turns a module off (or back on) for the whole dealership. The platform entitlement stays. */
export async function setTenantModuleEnabled(input: {
  moduleKey: string;
  enabled: boolean;
  reason: string;
}) {
  const { error } = await createClient().rpc('set_tenant_module_enabled', {
    target_module_key: input.moduleKey,
    target_enabled: input.enabled,
    target_reason: input.reason.trim(),
  });
  failure(error, 'The module could not be changed.');
}

/** Gives a custom role no access, view access or full access to one module. */
export async function setRoleModuleAccess(input: {
  roleId: string;
  moduleKey: string;
  level: ModuleAccessLevel;
  reason: string;
}) {
  const { error } = await createClient().rpc('set_role_module_access', {
    target_role_id: input.roleId,
    target_module_key: input.moduleKey,
    target_level: input.level,
    target_reason: input.reason.trim(),
  });
  failure(error, 'The role access could not be changed.');
}
