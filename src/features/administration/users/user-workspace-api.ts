import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import {
  normalizeUserSearch,
  userSortValues,
  userStatusValues,
  type UserWorkspaceQuery,
} from './user-workspace-query';

export const userAdministrationModes = ['USER_ADMIN', 'CLIENT_ADMIN_BOOTSTRAP'] as const;
export type UserAdministrationMode = (typeof userAdministrationModes)[number];

export const dataScopeSchema = z.enum([
  'OWN_RECORDS',
  'OWN_TEAM',
  'ONE_BRANCH',
  'SELECTED_BRANCHES',
  'ALL_BRANCHES',
  'ORGANIZATION',
]);
export type UserDataScope = z.infer<typeof dataScopeSchema>;

const branchSchema = z.object({ id: z.uuid(), name: z.string(), code: z.string() });
const teamSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  branch_id: z.uuid(),
  member_type: z.string().optional(),
});
const roleSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  role_key: z.string(),
  authority_level: z.coerce.number().int(),
  mfa_required: z.boolean(),
});

const userRecordSchema = z.object({
  id: z.uuid(),
  full_name: z.string(),
  email: z.email(),
  phone: z.string().nullable(),
  employee_id: z.string().nullable(),
  active: z.boolean(),
  mfa_required: z.boolean(),
  version: z.coerce.number().int().positive(),
  assignment_id: z.uuid(),
  role_id: z.uuid(),
  role_name: z.string(),
  role_key: z.string(),
  authority_level: z.coerce.number().int(),
  data_scope: dataScopeSchema,
  scope_branch_id: z.uuid().nullable(),
  selected_branch_ids: z.array(z.uuid()),
  branches: z.array(branchSchema),
  teams: z.array(teamSchema),
  created_at: z.string(),
  updated_at: z.string(),
  can_edit: z.boolean(),
  last_sign_in_at: z.string().nullable().optional(),
  invited: z.boolean().nullable().optional(),
  mfa_enrolled: z.boolean().optional(),
  locked: z.boolean().optional(),
});

const workspaceSchema = z.object({
  organization_id: z.uuid(),
  mode: z.enum(userAdministrationModes),
  records: z.array(userRecordSchema),
  total: z.coerce.number().int().nonnegative(),
  kpis: z.object({
    total_users: z.coerce.number().int().nonnegative(),
    active_users: z.coerce.number().int().nonnegative(),
    inactive_users: z.coerce.number().int().nonnegative(),
    mfa_required: z.coerce.number().int().nonnegative(),
    mfa_enabled: z.coerce.number().int().nonnegative().optional(),
    locked_users: z.coerce.number().int().nonnegative().optional(),
    invited_users: z.coerce.number().int().nonnegative().optional(),
    signed_in_7d: z.coerce.number().int().nonnegative().optional(),
  }),
});

const optionsSchema = z.object({
  organization_id: z.uuid(),
  mode: z.enum(userAdministrationModes),
  roles: z.array(roleSchema),
  branches: z.array(branchSchema),
  teams: z.array(teamSchema.omit({ member_type: true })),
  data_scopes: z.array(z.object({ value: dataScopeSchema, label: z.string() })),
  // Which branches already have a System Administrator; filled only for a Client Admin.
  system_admin_coverage: z
    .array(
      z.object({
        user_id: z.uuid(),
        full_name: z.string(),
        all_branches: z.boolean(),
        branch_id: z.uuid().nullable(),
      }),
    )
    .default([]),
});

export type UserAdministrationRecord = z.infer<typeof userRecordSchema>;
export type UserWorkspaceResult = z.infer<typeof workspaceSchema>;
export type UserAdministrationOptions = z.infer<typeof optionsSchema>;
export type UserMutationInput = {
  mode: UserAdministrationMode;
  fullName: string;
  phone: string;
  employeeId: string;
  roleId: string;
  dataScope: UserDataScope;
  scopeBranchId: string | null;
  selectedBranchIds: string[];
  teamIds: string[];
  active: boolean;
  mfaRequired: boolean;
};

export async function fetchUserWorkspace(
  query: UserWorkspaceQuery,
  mode: UserAdministrationMode,
): Promise<UserWorkspaceResult> {
  const { data, error } = await createClient().rpc('get_tenant_user_workspace', {
    target_page: query.page,
    target_page_size: query.pageSize,
    target_search: normalizeUserSearch(query.search),
    target_status: userStatusValues[query.status],
    target_role_id: query.roleId || null,
    target_branch_id: query.branchId || null,
    target_sort: userSortValues[query.sort],
    target_mode: mode,
    target_team_id: query.teamId || null,
    target_scope: query.scope === 'all' ? 'ALL' : query.scope,
  });
  if (error) throw error;
  return workspaceSchema.parse(data);
}

export async function fetchUserAdministrationOptions(mode: UserAdministrationMode) {
  const { data, error } = await createClient().rpc('get_tenant_user_admin_options', {
    target_mode: mode,
  });
  if (error) throw error;
  return optionsSchema.parse(data);
}

type EdgeEnvelope<T> = {
  ok: boolean;
  data: T | null;
  error: { code: string; message: string } | null;
  request_id: string;
};

export class UserAdministrationError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function invokeUserFunction<T>(
  name: 'tenant-user-invite' | 'tenant-user-update',
  requestId: string,
  body: Record<string, unknown>,
) {
  const { data, error } = await createClient().functions.invoke<EdgeEnvelope<T>>(name, {
    body,
    headers: { 'x-request-id': requestId },
  });
  let envelope = data;
  if (!envelope && error && 'context' in error) {
    const context = (error as { context?: unknown }).context;
    if (context instanceof Response) {
      try {
        envelope = (await context.clone().json()) as EdgeEnvelope<T>;
      } catch {
        // A gateway/network failure may not have a JSON Edge envelope.
      }
    }
  }
  if (error || !envelope?.ok || !envelope.data)
    throw new UserAdministrationError(
      envelope?.error?.code ?? 'USER_ADMINISTRATION_REQUEST_FAILED',
      envelope?.error?.message ?? error?.message ?? 'The user request failed.',
    );
  return envelope.data;
}

/**
 * What happened to the invited user's TeleCMI agent. CREATED / LINKED_EXISTING /
 * ALREADY_LINKED mean they can call from the CRM; SKIPPED means they do not
 * need one (role, no mobile, no line); FAILED carries the reason to show.
 */
export type InviteTelecmiOutcome =
  | {
      status: 'CREATED' | 'LINKED_EXISTING' | 'ALREADY_LINKED';
      agent_user_id: string;
      extension: number | null;
    }
  | { status: 'SKIPPED'; code: string }
  | { status: 'FAILED'; code: string; message: string };

export function describeInviteTelecmiOutcome(outcome: InviteTelecmiOutcome | undefined) {
  if (!outcome) return null;
  if (outcome.status === 'CREATED')
    return `TeleCMI agent created on extension ${outcome.extension ?? '—'}.`;
  if (outcome.status === 'LINKED_EXISTING' || outcome.status === 'ALREADY_LINKED')
    return 'Linked to the TeleCMI agent that already uses this mobile.';
  if (outcome.status === 'FAILED') return `TeleCMI agent not created: ${outcome.message}`;
  return null;
}

export function inviteTenantUser(input: UserMutationInput & { email: string; requestId: string }) {
  return invokeUserFunction<{ user_id: string; version: number; telecmi?: InviteTelecmiOutcome }>(
    'tenant-user-invite',
    input.requestId,
    {
      mode: input.mode,
      email: input.email.trim().toLowerCase(),
      full_name: input.fullName.trim(),
      phone: input.phone.trim() || undefined,
      employee_id: input.employeeId.trim() || undefined,
      role_id: input.roleId,
      data_scope: input.dataScope,
      scope_branch_id: input.scopeBranchId,
      selected_branch_ids: input.selectedBranchIds,
      team_ids: input.teamIds,
      active: input.active,
      mfa_required: input.mfaRequired,
    },
  );
}

export function updateTenantUser(
  input: UserMutationInput & { userId: string; expectedVersion: number; requestId: string },
) {
  return invokeUserFunction<{ user_id: string; version: number }>(
    'tenant-user-update',
    input.requestId,
    {
      mode: input.mode,
      user_id: input.userId,
      expected_version: input.expectedVersion,
      full_name: input.fullName.trim(),
      phone: input.phone.trim() || undefined,
      employee_id: input.employeeId.trim() || undefined,
      role_id: input.roleId,
      data_scope: input.dataScope,
      scope_branch_id: input.scopeBranchId,
      selected_branch_ids: input.selectedBranchIds,
      team_ids: input.teamIds,
      active: input.active,
      mfa_required: input.mfaRequired,
    },
  );
}

/** Sends a password reset, or re-sends an invitation never accepted (tenant-user-access). */
export async function sendUserAccessEmail(input: {
  userId: string;
  action: 'password_reset' | 'resend_invite';
  mode: UserAdministrationMode;
  requestId: string;
}) {
  const { data, error } = await createClient().functions.invoke<
    EdgeEnvelope<{ user_id: string; action: string; status: string }>
  >('tenant-user-access', {
    body: { user_id: input.userId, action: input.action, mode: input.mode },
    headers: { 'x-request-id': input.requestId },
  });
  let envelope = data;
  if (!envelope && error && 'context' in error) {
    const context = (error as { context?: unknown }).context;
    if (context instanceof Response) {
      try {
        envelope = (await context.clone().json()) as EdgeEnvelope<{
          user_id: string;
          action: string;
          status: string;
        }>;
      } catch {
        // A gateway/network failure may not have a JSON envelope.
      }
    }
  }
  if (error || !envelope?.ok || !envelope.data)
    throw new UserAdministrationError(
      envelope?.error?.code ?? 'USER_ACCESS_FAILED',
      envelope?.error?.message ?? 'The email could not be sent.',
    );
  return envelope.data;
}

const securityActionErrors: Record<string, string> = {
  PERMISSION_DENIED: 'You cannot manage this user.',
  REASON_REQUIRED: 'Give a reason of at least 5 characters.',
};

function securityActionError(error: { message: string }) {
  return new UserAdministrationError(
    error.message,
    securityActionErrors[error.message] ?? 'The change could not be made. Try again.',
  );
}

/** Removes the user's authenticator and signs them out; they enrol again at next sign-in. */
export async function resetUserMfa(userId: string, reason: string, mode: UserAdministrationMode) {
  const { data, error } = await createClient().rpc('tenant_user_reset_mfa', {
    target_user_id: userId,
    target_reason: reason.trim(),
    target_mode: mode,
  });
  if (error) throw securityActionError(error);
  return z.object({ factors_removed: z.number(), sessions_revoked: z.number() }).parse(data);
}

/** Signs the user out of every device. */
export async function revokeUserSessions(userId: string, mode: UserAdministrationMode) {
  const { data, error } = await createClient().rpc('tenant_user_revoke_sessions', {
    target_user_id: userId,
    target_mode: mode,
  });
  if (error) throw securityActionError(error);
  return z.object({ sessions_revoked: z.number() }).parse(data);
}

const unlockResultSchema = z.object({
  unlocked: z.boolean(),
  locks_cleared: z.number(),
});

/**
 * Clears a sign-in or MFA lock left by repeated failed attempts (unlock_user_login,
 * permission user.manage, audited as security.login_unlocked).
 */
export async function unlockUserLogin(userId: string) {
  const { data, error } = await createClient().rpc('unlock_user_login', {
    target_user_id: userId,
  });
  if (error)
    throw new UserAdministrationError(
      error.message === 'PERMISSION_DENIED' ? 'PERMISSION_DENIED' : 'UNLOCK_FAILED',
      error.message === 'PERMISSION_DENIED'
        ? 'You do not have permission to clear sign-in locks.'
        : 'The sign-in lock could not be cleared. Try again.',
    );
  return unlockResultSchema.parse(data);
}
