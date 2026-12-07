import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

const contextSchema = z.object({
  destination: z.string(),
  tenant_status: z.string().nullable().optional(),
  role_key: z.string().nullable().optional(),
  data_scope: z.string().nullable().optional(),
  mfa_required: z.boolean().optional(),
  mfa_satisfied: z.boolean().optional(),
  support_controller: z.boolean().nullable().optional(),
});
const auditLogIdSchema = z.union([
  z.string().regex(/^[1-9]\d*$/),
  z
    .number()
    .int()
    .positive()
    .refine(Number.isSafeInteger, 'Audit log identity exceeds the safe integer range')
    .transform(String),
]);
const auditSchema = z.object({
  id: auditLogIdSchema,
  action: z.string(),
  resource_type: z.string(),
  created_at: z.string(),
});

export async function fetchSecurityPosture(signal?: AbortSignal) {
  const supabase = createClient();
  const contextRequest = supabase.rpc('get_access_context');
  // The RPC applies audit_logs' RLS rules once per scope instead of per row.
  const auditRequest = supabase.rpc('get_audit_log_page', { page_limit: 8 });
  const [contextResponse, auditResponse, assuranceResponse] = await Promise.all([
    signal ? contextRequest.abortSignal(signal) : contextRequest,
    signal ? auditRequest.abortSignal(signal) : auditRequest,
    supabase.auth.mfa.getAuthenticatorAssuranceLevel(),
  ]);
  if (contextResponse.error) throw contextResponse.error;
  if (auditResponse.error) throw auditResponse.error;
  if (assuranceResponse.error) throw assuranceResponse.error;
  return {
    context: contextSchema.parse(contextResponse.data),
    auditEvents: z.array(auditSchema).parse(auditResponse.data ?? []),
    assurance: {
      currentLevel: assuranceResponse.data?.currentLevel ?? 'aal1',
      nextLevel: assuranceResponse.data?.nextLevel ?? 'aal1',
    },
  };
}

// ---------------------------------------------------------------------------------------
// Dealership-wide security (System Administrator, §54.8 §43-46): get_tenant_security_overview
// ---------------------------------------------------------------------------------------
export const tenantSecurityFilters = [
  'ATTENTION',
  'LOCKED',
  'MFA_MISSING',
  'FAILED',
  'ALL',
] as const;
export type TenantSecurityFilter = (typeof tenantSecurityFilters)[number];

const securityAccountSchema = z.object({
  id: z.string().uuid(),
  full_name: z.string().nullable(),
  email: z.string().nullable(),
  role_name: z.string().nullable(),
  active: z.boolean(),
  is_self: z.boolean(),
  last_sign_in_at: z.string().nullable(),
  mfa_required: z.boolean(),
  mfa_enrolled: z.boolean(),
  locked: z.boolean(),
  failed_24h: z.number(),
  suspicious: z.boolean(),
  active_sessions: z.number(),
});
export type SecurityAccount = z.infer<typeof securityAccountSchema>;

const tenantSecuritySchema = z.object({
  kpis: z.object({
    users: z.number(),
    privileged: z.number(),
    privileged_mfa: z.number(),
    mfa_enrolled: z.number(),
    admin_accounts: z.number(),
    locked: z.number(),
    mfa_missing: z.number(),
    failed_24h: z.number(),
    accounts_with_failures: z.number(),
    suspicious: z.number(),
    active_sessions: z.number(),
  }),
  daily: z.array(z.object({ day: z.string(), password: z.number(), mfa: z.number() })),
  total: z.number(),
  rows: z.array(securityAccountSchema),
  events: z.array(
    z.object({
      id: auditLogIdSchema,
      created_at: z.string(),
      action: z.string(),
      actor_name: z.string().nullable(),
      result: z.string().nullable(),
    }),
  ),
});
export type TenantSecurity = z.infer<typeof tenantSecuritySchema>;

export async function fetchTenantSecurity(
  input: { filter: TenantSecurityFilter; search: string; page: number; pageSize: number },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_tenant_security_overview', {
    target_filter: input.filter,
    target_search: input.search.trim() || null,
    page_number: input.page,
    page_size: input.pageSize,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw new Error(error.message);
  return tenantSecuritySchema.parse(data);
}
