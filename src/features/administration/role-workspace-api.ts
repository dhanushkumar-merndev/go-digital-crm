import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import type { RoleWorkspaceQuery } from './role-workspace-query';
import { isVersionConflictCode } from '../../lib/supabase/version-conflict';

const roleRecordSchema = z.object({
  id: z.uuid(),
  name: z.string().min(1),
  role_key: z.string().min(1),
  authority_level: z.coerce.number().int().min(0).max(1000),
  system_role: z.boolean(),
  mfa_required: z.boolean(),
  permissions: z.array(z.string()),
  assigned_users: z.coerce.number().int().nonnegative(),
  can_edit: z.boolean(),
  /** How this dealership's built-in role differs from the default. */
  overrides: z.record(z.string(), z.enum(['GRANTED', 'REVOKED'])).default({}),
  archived: z.boolean().optional(),
  created_at: z.string(),
  updated_at: z.string(),
});

const roleWorkspaceSchema = z.object({
  records: z.array(roleRecordSchema),
  total: z.coerce.number().int().nonnegative(),
  kpis: z.object({
    total_roles: z.coerce.number().int().nonnegative(),
    custom_roles: z.coerce.number().int().nonnegative(),
    mfa_roles: z.coerce.number().int().nonnegative(),
    assigned_users: z.coerce.number().int().nonnegative(),
  }),
  viewer: z.object({
    organization_id: z.uuid(),
    authority_ceiling: z.coerce.number().int().min(1).max(1000),
    can_manage: z.boolean(),
  }),
});

const delegablePermissionSchema = z.object({
  permission_key: z.string().min(1).max(100),
  module: z.string().min(1).max(100),
  description: z.string().min(1).max(500),
});

export type RoleAdministrationRecord = z.infer<typeof roleRecordSchema>;
export type RoleWorkspaceResult = z.infer<typeof roleWorkspaceSchema>;
export type DelegablePermission = z.infer<typeof delegablePermissionSchema>;

export async function fetchRoleWorkspace(query: RoleWorkspaceQuery): Promise<RoleWorkspaceResult> {
  const { data, error } = await createClient().rpc('get_role_administration_page', {
    search_term: query.search || null,
    role_filter: query.filter,
    page_size: query.pageSize,
    page_offset: (query.page - 1) * query.pageSize,
    sort_key: query.sort,
  });
  if (error) throw error;
  return roleWorkspaceSchema.parse(data);
}

export async function fetchDelegablePermissions(): Promise<DelegablePermission[]> {
  const { data, error } = await createClient().rpc('list_delegable_role_permissions');
  if (error) throw error;
  return z.array(delegablePermissionSchema).parse(data ?? []);
}

export async function saveDelegatedRole(input: {
  roleId?: string;
  expectedUpdatedAt?: string;
  name: string;
  roleKey: string;
  authorityLevel: number;
  requireMfa: boolean;
  permissionKeys: string[];
}) {
  const { data, error } = await createClient().rpc('save_delegated_role', {
    target_role_id: input.roleId ?? null,
    expected_updated_at: input.expectedUpdatedAt ?? null,
    target_role_name: input.name.trim(),
    target_role_key: input.roleKey,
    target_authority_level: input.authorityLevel,
    target_require_mfa: input.requireMfa,
    target_permission_keys: input.permissionKeys,
  });
  if (error) throw error;
  return roleRecordSchema.partial().parse(data);
}

export function isRoleVersionConflict(error: unknown) {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; message?: unknown };
  return isVersionConflictCode(candidate.code) || candidate.message === 'ROLE_VERSION_CONFLICT';
}

/** The most permissions one custom role can hold; the database checks the same number. */
export const MAX_ROLE_PERMISSIONS = 200;

const roleErrors: Record<string, string> = {
  ROLE_VERSION_CONFLICT:
    'Someone else changed this role. Close this window and open it again to see the latest.',
  BUILTIN_ROLE_LOCKED: 'This role cannot be changed from your account.',
  ROLE_ADMINISTRATION_ACCESS_REQUIRED:
    'Only a Client Admin or an all-branches System Administrator can change roles.',
  PERMISSION_DELEGATION_CEILING_EXCEEDED:
    'This includes a permission your own role does not have, so you cannot give it.',
  AUTHORITY_CEILING_EXCEEDED: 'The level must be below your own.',
  TELECALLER_APPOINTMENT_PERMISSION_NOT_ALLOWED:
    'Appointment permissions cannot be given to the Telecaller role.',
  ROLE_NEEDS_ONE_PERMISSION: 'Leave at least one permission on the role.',
  REASON_REQUIRED: 'Give a reason of at least 5 characters.',
};

export function roleErrorMessage(error: unknown) {
  const message =
    error && typeof error === 'object'
      ? String((error as { message?: unknown }).message ?? '')
      : '';
  if (isRoleVersionConflict(error)) return roleErrors.ROLE_VERSION_CONFLICT;
  return roleErrors[message] ?? 'The role could not be saved. Check it and try again.';
}

/** Changes what a built-in role can do, for this dealership only. */
export async function saveBuiltinRolePermissions(input: {
  roleId: string;
  expectedUpdatedAt: string;
  permissionKeys: string[];
  reason: string;
}) {
  const { error } = await createClient().rpc('save_builtin_role_permissions', {
    target_role_id: input.roleId,
    expected_updated_at: input.expectedUpdatedAt,
    target_permission_keys: input.permissionKeys,
    target_reason: input.reason.trim(),
  });
  if (error) throw error;
}

export async function resetBuiltinRolePermissions(input: {
  roleId: string;
  expectedUpdatedAt: string;
  reason: string;
}) {
  const { error } = await createClient().rpc('reset_builtin_role_permissions', {
    target_role_id: input.roleId,
    expected_updated_at: input.expectedUpdatedAt,
    target_reason: input.reason.trim(),
  });
  if (error) throw error;
}

const archiveErrors: Record<string, string> = {
  ROLE_STILL_ASSIGNED: 'Move every user off this role before archiving it.',
  SYSTEM_ROLE_IMMUTABLE: 'Built-in roles cannot be archived.',
  REASON_REQUIRED: 'Give a reason of at least 5 characters.',
};

/** Archives a custom role (it can no longer be given to anyone) or restores it. */
export async function setCustomRoleArchived(input: {
  roleId: string;
  archived: boolean;
  reason: string;
}) {
  const { error } = await createClient().rpc('set_custom_role_archived', {
    target_role_id: input.roleId,
    target_archived: input.archived,
    target_reason: input.reason.trim(),
  });
  if (error) throw new Error(archiveErrors[error.message] ?? 'The role could not be changed.');
}
