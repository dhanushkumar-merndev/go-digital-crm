import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

const resultSchema = z.object({
  days: z.union([z.literal(7), z.literal(14), z.literal(30)]),
  total: z.coerce.number().int().nonnegative(),
  kpis: z.object({
    used_period: z.coerce.number().nonnegative(),
    remaining: z.coerce.number(),
    allocated: z.coerce.number().nonnegative(),
    average_daily_usage: z.coerce.number().nonnegative(),
    used_today: z.coerce.number().nonnegative(),
    low_threshold: z.coerce.number(),
    low_balance_tenants: z.coerce.number().int().nonnegative(),
  }),
  top_tenants: z.array(z.object({ id: z.uuid(), name: z.string(), value: z.coerce.number() })),
  daily: z.array(z.object({ name: z.string(), value: z.coerce.number().nonnegative() })),
  features: z.array(z.object({ name: z.string(), value: z.coerce.number().nonnegative() })),
  organizations: z.array(
    z.object({
      id: z.uuid(),
      name: z.string().min(1),
      status: z.enum([
        'ONBOARDING',
        'UNDER_REVIEW',
        'CHANGES_REQUIRED',
        'ACTIVE',
        'SUPPORT_MAINTENANCE',
        'SUSPENDED',
        'REJECTED',
        'SOFT_DELETED',
      ]),
      credit_allocation_allowed: z.boolean(),
      used_period: z.coerce.number().nonnegative(),
      balance: z.coerce.number(),
      daily_average: z.coerce.number().nonnegative(),
    }),
  ),
});

export type PlatformAiUsage = z.infer<typeof resultSchema>;

const creditGrantResultSchema = z.object({
  ledger_id: z.uuid(),
  organization_id: z.uuid(),
  type: z.enum(['ALLOCATION', 'ADJUSTMENT']),
  amount: z.coerce.number().int(),
  balance_before: z.coerce.number().int(),
  balance: z.coerce.number().int(),
  expires_at: z.string().nullable(),
  replayed: z.boolean(),
});
export type CreditGrantResult = z.infer<typeof creditGrantResultSchema>;

const creditLedgerSchema = z.object({
  balance: z.coerce.number().int(),
  has_more: z.boolean(),
  next_cursor: z
    .object({
      created_at: z.string(),
      id: z.uuid(),
    })
    .nullable(),
  entries: z.array(
    z.object({
      id: z.uuid(),
      transaction_type: z.enum(['ALLOCATION', 'CONSUMPTION', 'ADJUSTMENT', 'REVERSAL']),
      amount: z.coerce.number().int(),
      feature: z.string().nullable(),
      source: z.string().nullable(),
      reason: z.string(),
      reference_id: z.string(),
      created_by_name: z.string(),
      user_name: z.string().nullable().optional(),
      balance_after: z.coerce.number().int().optional(),
      expires_at: z.string().nullable().optional(),
      created_at: z.string(),
    }),
  ),
});

export type PlatformAiCreditLedger = z.infer<typeof creditLedgerSchema>;
export type PlatformAiCreditLedgerCursor = NonNullable<PlatformAiCreditLedger['next_cursor']>;

export async function fetchPlatformAiUsage(input: {
  days: 7 | 14 | 30;
  page: number;
  search: string;
  signal?: AbortSignal;
}) {
  const request = createClient().rpc('get_platform_ai_usage_workspace', {
    target_days: input.days,
    target_page: input.page,
    target_page_size: 25,
    target_search: input.search.trim().slice(0, 80) || null,
  });
  const { data, error } = await (input.signal ? request.abortSignal(input.signal) : request);
  if (error) throw error;
  return resultSchema.parse(data);
}

/**
 * An allocation (positive, optionally expiring) or an adjustment (either sign, never below
 * zero). The request id makes a retry safe: the same id never adds Credits twice.
 */
export async function grantPlatformCredits(input: {
  organizationId: string;
  type: 'ALLOCATION' | 'ADJUSTMENT';
  amount: number;
  reason: string;
  reference: string;
  expiresAt: string | null;
  requestId: string;
}) {
  const { data, error } = await createClient().rpc('grant_platform_credits', {
    target_organization_id: input.organizationId,
    target_type: input.type,
    target_amount: input.amount,
    target_reason: input.reason.trim(),
    target_reference: input.reference.trim() || null,
    target_expires_at: input.expiresAt,
    target_request_id: input.requestId,
  });
  if (error) throw error;
  return creditGrantResultSchema.parse(data);
}

const tenantCreditDetailSchema = z.object({
  organization: z.object({
    id: z.uuid(),
    name: z.string(),
    status: z.string(),
    plan: z
      .object({ name: z.string(), monthly_credit_allowance: z.coerce.number().nullable() })
      .nullable(),
  }),
  kpis: z.object({
    balance: z.coerce.number(),
    allocated: z.coerce.number(),
    used: z.coerce.number(),
    used_today: z.coerce.number(),
    used_this_month: z.coerce.number(),
    last_allocation_at: z.string().nullable(),
    expiring_30_days: z.coerce.number(),
    low_threshold: z.coerce.number(),
  }),
  daily: z.array(z.object({ day: z.string(), used: z.coerce.number(), added: z.coerce.number() })),
  features: z.array(z.object({ name: z.string(), value: z.coerce.number() })),
});
export type TenantCreditDetail = z.infer<typeof tenantCreditDetailSchema>;

export async function fetchTenantCreditDetail(organizationId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_platform_tenant_credit_detail', {
    target_organization_id: organizationId,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return tenantCreditDetailSchema.parse(data);
}

export async function fetchPlatformAiCreditLedger(input: {
  organizationId: string;
  cursor: PlatformAiCreditLedgerCursor | null;
  signal?: AbortSignal;
}) {
  const request = createClient().rpc('get_platform_ai_credit_ledger', {
    target_organization_id: input.organizationId,
    target_before_at: input.cursor?.created_at ?? null,
    target_before_id: input.cursor?.id ?? null,
    target_page_size: 25,
  });
  const { data, error } = await (input.signal ? request.abortSignal(input.signal) : request);
  if (error) throw error;
  return creditLedgerSchema.parse(data);
}
