import { z } from 'zod';
import { invokePlatformFunction } from './platform-function';
import { createClient } from '@/lib/supabase/client';

const userSchema = z.object({
  id: z.uuid(),
  organization_id: z.uuid().nullable(),
  organization_name: z.string(),
  full_name: z.string(),
  email: z.string(),
  phone: z.string().nullable(),
  employee_id: z.string().nullable(),
  active: z.boolean(),
  mfa_required: z.boolean(),
  created_at: z.string(),
  updated_at: z.string(),
  branch_count: z.coerce.number().int().nonnegative(),
  roles: z.array(z.object({ name: z.string(), key: z.string(), scope: z.string() })),
});
const resultSchema = z.object({
  records: z.array(userSchema),
  total: z.coerce.number().int().nonnegative(),
  kpis: z.object({
    total: z.coerce.number().int().nonnegative(),
    active: z.coerce.number().int().nonnegative(),
    mfa_required: z.coerce.number().int().nonnegative(),
    organizations: z.coerce.number().int().nonnegative(),
  }),
});
export type PlatformUserAccessRecord = z.infer<typeof userSchema>;
export type PlatformUserAccessResult = z.infer<typeof resultSchema>;
export async function fetchPlatformUserAccess(
  input: {
    search: string;
    status: 'ALL' | 'ACTIVE' | 'INACTIVE';
    page: number;
    pageSize: 25 | 50 | 100;
  },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_platform_user_access_workspace', {
    target_search: input.search.trim().slice(0, 160),
    target_status: input.status,
    target_page: input.page,
    target_page_size: input.pageSize,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return resultSchema.parse(data);
}

const adminRowSchema = z.object({
  id: z.uuid(),
  full_name: z.string(),
  email: z.string(),
  active: z.boolean(),
  created_at: z.string(),
  last_sign_in_at: z.string().nullable(),
  mfa_enrolled: z.boolean(),
  created_by: z.string().nullable(),
});
const adminPageSchema = z.object({
  kpis: z.object({
    total: z.coerce.number(),
    active: z.coerce.number(),
    mfa_enrolled: z.coerce.number(),
    locked: z.coerce.number(),
  }),
  viewer_id: z.uuid(),
  total: z.coerce.number(),
  rows: z.array(adminRowSchema),
});
export type PlatformAdminRow = z.infer<typeof adminRowSchema>;
export type PlatformAdminPage = z.infer<typeof adminPageSchema>;

export async function fetchPlatformAdmins(
  input: {
    search: string;
    status: 'ALL' | 'ACTIVE' | 'INACTIVE';
    page: number;
    pageSize: 25 | 50 | 100;
  },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_platform_admin_page', {
    target_search: input.search.trim().slice(0, 120) || null,
    target_status: input.status,
    target_page: input.page,
    target_page_size: input.pageSize,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return adminPageSchema.parse(data);
}

export const PLATFORM_ADMIN_CONFIRMATION = 'ADD SUPER ADMIN';

export function createPlatformAdmin(input: {
  fullName: string;
  email: string;
  reason: string;
  confirm: string;
}) {
  return invokePlatformFunction<{ user_id: string; invite_status: 'SENT' | 'FAILED' }>(
    'platform-admin-create',
    {
      full_name: input.fullName.trim(),
      email: input.email.trim(),
      reason: input.reason.trim(),
      confirm: input.confirm.trim(),
    },
    'PLATFORM_ADMIN_CREATE_FAILED',
  );
}

export function platformAdminAction(input: {
  action: 'disable' | 'enable' | 'password_reset';
  userId: string;
  reason?: string;
}) {
  return invokePlatformFunction<{ user_id: string }>(
    'platform-admin-action',
    { action: input.action, user_id: input.userId, reason: input.reason?.trim() ?? '' },
    'PLATFORM_ADMIN_ACTION_FAILED',
  );
}

export const platformAdminErrorMessages: Record<string, string> = {
  CANNOT_CHANGE_SELF: 'You cannot disable your own account.',
  LAST_PLATFORM_ADMIN: 'This is the last active Super Admin.',
  USER_BELONGS_TO_DEALERSHIP: 'This email belongs to a dealership user. Use a separate email.',
  CONFIRMATION_REQUIRED: `Type ${'ADD SUPER ADMIN'} exactly.`,
  INVITE_FAILED: 'The invitation could not be created. The email may already have an account.',
  RATE_LIMITED: 'A reset email was sent less than a minute ago.',
  EMAIL_NOT_SENT: 'The email could not be sent. Check the email provider.',
  SUPER_ADMIN_MFA_REQUIRED: 'Verify your authenticator code and retry.',
};
