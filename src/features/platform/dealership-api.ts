import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { invokePlatformFunction, PlatformActionError } from './platform-function';
import {
  dealershipSortOptions,
  dealershipStatusValues,
  dealershipViewValues,
  type DealershipQuery,
} from './dealership-query';

export const tenantStatusSchema = z.enum([
  'ONBOARDING',
  'UNDER_REVIEW',
  'CHANGES_REQUIRED',
  'ACTIVE',
  'SUPPORT_MAINTENANCE',
  'SUSPENDED',
  'REJECTED',
  'SOFT_DELETED',
]);
export type TenantStatus = z.infer<typeof tenantStatusSchema>;

const count = z.coerce.number().int().nonnegative();

const dealershipSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  slug: z.string(),
  legal_name: z.string().nullable(),
  status: tenantStatusSchema,
  created_at: z.string(),
  deleted_at: z.string().nullable(),
  primary_phone: z.string().nullable(),
  contact_email: z.string().nullable(),
  state: z.string().nullable(),
  city: z.string().nullable(),
  owner: z
    .object({
      id: z.uuid(),
      full_name: z.string(),
      email: z.string(),
      phone: z.string().nullable(),
    })
    .nullable(),
  plan: z.object({ id: z.uuid(), name: z.string() }).nullable(),
  branch_count: count,
  user_count: count,
  max_users: z.coerce.number().nullable(),
  max_branches: z.coerce.number().nullable(),
  module_count: count,
  credit_balance: z.coerce.number(),
  low_credit_threshold: z.coerce.number(),
  last_activity_at: z.string().nullable(),
  last_sign_in_at: z.string().nullable(),
  active_users_7d: count,
  failing_connections: count,
  failing_connection_list: z
    .array(
      z.object({
        id: z.uuid(),
        provider_key: z.string(),
        display_name: z.string(),
        status: z.string(),
        error_code: z.string().nullable(),
        last_sync_at: z.string().nullable(),
        last_tested_at: z.string().nullable(),
        updated_at: z.string().nullable(),
      }),
    )
    .default([]),
  health: z.enum(['RED', 'AMBER', 'GREEN', 'NONE']),
  health_reasons: z.array(z.string()),
  leads_30d: count,
  leads_weekly: z.array(count),
  onboarding: z
    .object({
      steps_done: count,
      steps_total: count,
      documents_uploaded: count,
      documents_required: count,
    })
    .nullable(),
});
export type DealershipRecord = z.infer<typeof dealershipSchema>;

const viewCountsSchema = z.object({
  ALL: count,
  ATTENTION: count,
  // Older servers answer without it; treat that as zero rather than failing the page.
  HEALTHY: count.default(0),
  QUIET: count,
  LOW_CREDITS: count,
  ONBOARDING: count,
  SUSPENDED: count,
});
export type DealershipViewCounts = z.infer<typeof viewCountsSchema>;

const pageSchema = z.object({
  rows: z.array(dealershipSchema),
  total: count,
  view_counts: viewCountsSchema,
});

const kpiSchema = z.object({
  total: count,
  active: count,
  onboarding: count,
  attention: count,
  under_review: count,
  suspended: count,
  soft_deleted: count,
  rejected: count,
});
export type DealershipKpis = z.infer<typeof kpiSchema>;

export type DealershipResult = {
  records: DealershipRecord[];
  total: number;
  kpis: DealershipKpis;
  viewCounts: DealershipViewCounts;
};

/** One server-paginated page plus the tenant counts, in two parallel round trips. */
export async function fetchDealerships(
  query: DealershipQuery,
  signal?: AbortSignal,
): Promise<DealershipResult> {
  const supabase = createClient();
  const page = supabase.rpc('get_platform_dealership_page', {
    target_search: query.search || null,
    target_status: query.status === 'all' ? null : dealershipStatusValues[query.status],
    target_plan_id: query.plan || null,
    target_state: query.state || null,
    target_created_from: query.createdFrom || null,
    target_created_to: query.createdTo || null,
    target_sort: dealershipSortOptions[query.sort],
    target_page: query.page,
    target_page_size: query.pageSize,
    target_view: dealershipViewValues[query.view],
  });
  const kpis = supabase.rpc('get_platform_dealership_kpis');
  const [pageResponse, kpiResponse] = await Promise.all([
    signal ? page.abortSignal(signal) : page,
    signal ? kpis.abortSignal(signal) : kpis,
  ]);
  if (pageResponse.error) throw pageResponse.error;
  if (kpiResponse.error) throw kpiResponse.error;
  const parsed = pageSchema.parse(pageResponse.data);
  return {
    records: parsed.rows,
    total: parsed.total,
    viewCounts: parsed.view_counts,
    kpis: kpiSchema.parse((kpiResponse.data as unknown[] | null)?.[0] ?? {}),
  };
}

export type ProvisionResult = {
  organization_id: string;
  owner_user_id: string;
  status: string;
  /** SENT when the invite email was accepted; FAILED means resend it from Business Owners. */
  invite_status: 'SENT' | 'FAILED';
};

export type ProvisionInput = {
  organizationName: string;
  organizationSlug: string;
  legalName: string;
  gstNumber: string;
  ownerName: string;
  ownerEmail: string;
  ownerPhone: string;
  planId: string;
  primaryPhone: string;
  contactEmail: string;
  country: string;
  state: string;
  city: string;
  dealerOem: string;
  dealerCode: string;
  salesContact: string;
  notes: string;
};

export { PlatformActionError };

const optional = (value: string) => value.trim() || undefined;

export async function provisionDealership(input: ProvisionInput): Promise<ProvisionResult> {
  return invokePlatformFunction<ProvisionResult>(
    'tenant-provision',
    {
      organization_name: input.organizationName.trim(),
      organization_slug: input.organizationSlug,
      legal_name: optional(input.legalName),
      gst_number: optional(input.gstNumber)?.toUpperCase(),
      owner_name: input.ownerName.trim(),
      owner_email: input.ownerEmail.trim(),
      owner_phone: optional(input.ownerPhone),
      plan_id: input.planId || undefined,
      primary_phone: optional(input.primaryPhone),
      contact_email: optional(input.contactEmail),
      country: optional(input.country),
      state: optional(input.state),
      city: optional(input.city),
      dealer_oem: optional(input.dealerOem),
      dealer_code: optional(input.dealerCode),
      sales_contact: optional(input.salesContact),
      notes: optional(input.notes),
    },
    'TENANT_PROVISION_FAILED',
  );
}

export const provisionErrorMessages: Record<string, string> = {
  OWNER_ALREADY_PROVISIONED:
    'That email already belongs to a CRM user. Use a different Business Owner email.',
  ORGANIZATION_SLUG_TAKEN: 'That tenant slug is taken. Choose another one.',
  PLAN_NOT_FOUND: 'The selected plan is inactive or no longer exists.',
  OWNER_INVITE_FAILED: 'The owner account could not be prepared. Nothing was created.',
  INVALID_PAYLOAD: 'Some fields are invalid. Check the slug, emails and GST number.',
};

/** Suspend, reactivate, or reopen a rejected tenant. The server checks every move. */
export async function setTenantStatus(input: {
  organizationId: string;
  status: 'SUSPENDED' | 'ACTIVE' | 'CHANGES_REQUIRED';
  reason: string;
}) {
  const { data, error } = await createClient().rpc('set_tenant_status', {
    target_organization_id: input.organizationId,
    target_status: input.status,
    target_reason: input.reason.trim(),
    target_request_id: crypto.randomUUID(),
  });
  if (error) throw new PlatformActionError(error.message || 'TENANT_STATUS_CHANGE_FAILED');
  return z
    .object({
      organization_id: z.uuid(),
      from_status: tenantStatusSchema,
      status: tenantStatusSchema,
      revoked_sessions: count,
    })
    .parse(data);
}

export const tenantStatusErrorMessages: Record<string, string> = {
  END_SUPPORT_SESSION_FIRST: 'End the active support session before changing this tenant.',
  TENANT_SOFT_DELETED: 'This tenant is soft deleted. Restore it from Data Retention first.',
  TENANT_ALREADY_SUSPENDED: 'This tenant is already suspended.',
  TENANT_NOT_SUSPENDED: 'Only a suspended tenant can be reactivated.',
  ONLY_REJECTED_TENANTS_REOPEN: 'Only a rejected onboarding can be reopened.',
  REASON_REQUIRED: 'Enter a reason of at least 5 characters.',
  PLATFORM_MFA_REQUIRED: 'Verify your authenticator code again, then retry.',
};

/** Platform fields a Super Admin may correct after creation. */
export async function updatePlatformDealership(input: {
  organizationId: string;
  details: Partial<
    Record<
      | 'name'
      | 'primary_phone'
      | 'contact_email'
      | 'country'
      | 'state'
      | 'city'
      | 'dealer_oem'
      | 'dealer_code'
      | 'sales_contact'
      | 'notes',
      string
    >
  >;
}) {
  const { error } = await createClient().rpc('update_platform_dealership', {
    target_organization_id: input.organizationId,
    target_details: input.details,
    target_request_id: crypto.randomUUID(),
  });
  if (error) throw new PlatformActionError(error.message || 'DEALERSHIP_UPDATE_FAILED');
}

/** Active plans, for the plan pickers on Dealerships and the create dialog. */
export async function fetchActivePlans(signal?: AbortSignal) {
  // subscription_plans is not a REST table; the plan workspace RPC is Super Admin guarded.
  const request = createClient().rpc('get_platform_subscription_plan_workspace');
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  const plans = z
    .object({
      plans: z.array(z.object({ id: z.uuid(), name: z.string(), active: z.boolean() })),
    })
    .parse(data).plans;
  return plans
    .filter((plan) => plan.active)
    .map(({ id, name }) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Every dealership matching the current filters, for the CSV export: the list is read a page
 * of 100 at a time, so the export follows the same scope, search and view as the screen.
 */
export async function fetchAllDealershipsForExport(query: DealershipQuery) {
  const rows: DealershipRecord[] = [];
  for (let page = 1; page <= 50; page += 1) {
    const result = await fetchDealerships({ ...query, page, pageSize: 100 });
    rows.push(...result.records);
    if (rows.length >= result.total || result.records.length === 0) break;
  }
  return rows;
}
