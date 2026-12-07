import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { tenantStatusSchema } from './dealership-api';
import { invokePlatformFunction, PlatformActionError } from './platform-function';

export const ownerAccountStatuses = [
  'all',
  'ACTIVE',
  'INVITED',
  'LOCKED',
  'DISABLED',
  'MFA_MISSING',
] as const;
export type OwnerAccountFilter = (typeof ownerAccountStatuses)[number];

export const ownerAccountLabels: Record<OwnerAccountFilter, string> = {
  all: 'All accounts',
  ACTIVE: 'Active',
  INVITED: 'Invite pending',
  LOCKED: 'Locked',
  DISABLED: 'Disabled',
  MFA_MISSING: 'MFA not enrolled',
};

const accountStatusSchema = z.enum(['ACTIVE', 'INVITED', 'LOCKED', 'DISABLED', 'MISSING']);
const count = z.coerce.number().int().nonnegative();

const ownerSchema = z.object({
  id: z.uuid(),
  full_name: z.string(),
  email: z.string(),
  phone: z.string().nullable(),
  organization_id: z.uuid(),
  organization_name: z.string(),
  tenant_status: tenantStatusSchema,
  primary_owner: z.boolean(),
  account_status: accountStatusSchema,
  temporarily_locked: z.boolean(),
  mfa_enrolled: z.boolean(),
  last_sign_in_at: z.string().nullable(),
  created_at: z.string(),
});
export type BusinessOwnerRecord = z.infer<typeof ownerSchema>;

const pageSchema = z.object({
  total: count,
  kpis: z.object({
    total: count,
    active: count,
    invited: count,
    mfa_enrolled: count,
    locked: count,
  }),
  rows: z.array(ownerSchema),
});
export type BusinessOwnerPage = z.infer<typeof pageSchema>;

export type BusinessOwnerQuery = {
  page: number;
  pageSize: 25 | 50 | 100;
  search: string;
  account: OwnerAccountFilter;
};

export function parseBusinessOwnerQuery(params: URLSearchParams): BusinessOwnerQuery {
  const page = Number.parseInt(params.get('page') ?? '', 10);
  const pageSize = Number.parseInt(params.get('pageSize') ?? '', 10);
  const account = params.get('account') as OwnerAccountFilter | null;
  return {
    page: Number.isSafeInteger(page) && page > 0 ? page : 1,
    pageSize: pageSize === 50 || pageSize === 100 ? pageSize : 25,
    search: (params.get('q') ?? '').trim().slice(0, 160),
    account: account && ownerAccountStatuses.includes(account) ? account : 'all',
  };
}

export function toBusinessOwnerQueryString(query: BusinessOwnerQuery) {
  const params = new URLSearchParams();
  if (query.page > 1) params.set('page', String(query.page));
  if (query.pageSize !== 25) params.set('pageSize', String(query.pageSize));
  if (query.search) params.set('q', query.search);
  if (query.account !== 'all') params.set('account', query.account);
  return params.toString();
}

export async function fetchBusinessOwners(query: BusinessOwnerQuery, signal?: AbortSignal) {
  const request = createClient().rpc('get_platform_business_owner_page', {
    target_search: query.search || null,
    target_account_status: query.account === 'all' ? null : query.account,
    target_tenant_status: null,
    target_page: query.page,
    target_page_size: query.pageSize,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return pageSchema.parse(data);
}

const detailSchema = z.object({
  profile: z.object({
    id: z.uuid(),
    full_name: z.string(),
    email: z.string(),
    phone: z.string().nullable(),
    active: z.boolean(),
    mfa_required: z.boolean(),
    created_at: z.string(),
  }),
  account: z.object({
    status: accountStatusSchema,
    temporarily_locked: z.boolean(),
    mfa_enrolled: z.boolean(),
    last_sign_in_at: z.string().nullable(),
    invited_at: z.string().nullable(),
    email_confirmed_at: z.string().nullable(),
    banned_until: z.string().nullable(),
  }),
  organization: z
    .object({
      id: z.uuid(),
      name: z.string(),
      slug: z.string(),
      status: tenantStatusSchema,
      primary_owner: z.boolean(),
    })
    .nullable(),
  roles: z.array(
    z.object({
      role_key: z.string(),
      name: z.string(),
      data_scope: z.string(),
      active: z.boolean(),
    }),
  ),
  sessions: z.array(
    z.object({
      id: z.uuid(),
      created_at: z.string(),
      refreshed_at: z.string().nullable(),
      aal: z.string().nullable(),
      user_agent: z.string(),
      ip: z.string().nullable(),
    }),
  ),
  history: z.array(
    z.object({
      // audit_logs ids are bigint, not uuid.
      id: z.coerce.number().int(),
      action: z.string(),
      created_at: z.string(),
      actor: z.string().nullable(),
      metadata: z.record(z.string(), z.unknown()).nullable(),
    }),
  ),
});
export type BusinessOwnerDetail = z.infer<typeof detailSchema>;

export async function fetchBusinessOwnerDetail(userId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_platform_business_owner_detail', {
    target_user_id: userId,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return detailSchema.parse(data);
}

/** Resend the setup invite, or email a password-reset link. Sent from crm-api. */
export async function runOwnerEmailAction(input: {
  userId: string;
  action: 'resend_invite' | 'password_reset';
}) {
  return invokePlatformFunction<{ status: string }>(
    'platform-owner-action',
    { action: input.action, user_id: input.userId },
    'OWNER_ACTION_FAILED',
  );
}

export async function setUserLock(input: { userId: string; locked: boolean; reason: string }) {
  const { data, error } = await createClient().rpc('platform_set_user_lock', {
    target_user_id: input.userId,
    target_locked: input.locked,
    target_reason: input.reason.trim(),
    target_request_id: crypto.randomUUID(),
  });
  if (error) throw new PlatformActionError(error.message || 'LOCK_CHANGE_FAILED');
  return z.object({ user_id: z.uuid(), locked: z.boolean(), ended_sessions: count }).parse(data);
}

export const ownerActionErrorMessages: Record<string, string> = {
  INVITE_ALREADY_ACCEPTED: 'This owner already set a password. Send a password reset instead.',
  ACCOUNT_LOCKED: 'Unlock the account before sending it a link.',
  RATE_LIMITED: 'A reset email went out less than a minute ago. Wait, then try again.',
  EMAIL_NOT_SENT: 'The email provider did not accept the message. Try again shortly.',
  BUSINESS_OWNER_NOT_FOUND: 'This Business Owner no longer exists.',
  SUPER_ADMIN_MFA_REQUIRED: 'Verify your authenticator code again, then retry.',
  REASON_REQUIRED: 'Enter a reason of at least 5 characters.',
  PLATFORM_MFA_REQUIRED: 'Verify your authenticator code again, then retry.',
};
