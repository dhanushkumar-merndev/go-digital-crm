import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { platformDealershipActivitySchema } from './dealership-detail-query';

const dealershipDetailSchema = z.object({
  organization: z.object({
    id: z.uuid(),
    name: z.string().min(1),
    slug: z.string().min(1),
    legal_name: z.string().nullable(),
    gst_number: z.string().nullable(),
    status: z.string(),
    created_at: z.string(),
    owner_name: z.string().nullable(),
    owner_email: z.string().nullable(),
    owner_phone: z.string().nullable(),
  }),
  kpis: z.object({
    branches: z.coerce.number().int().nonnegative(),
    users: z.coerce.number().int().nonnegative(),
    leads_this_week: z.coerce.number().int().nonnegative(),
    bookings_this_week: z.coerce.number().int().nonnegative(),
    enabled_modules: z.coerce.number().int().nonnegative(),
  }),
  daily: z.array(
    z.object({
      name: z.string(),
      leads: z.coerce.number().int().nonnegative(),
      bookings: z.coerce.number().int().nonnegative(),
    }),
  ),
  lead_sources: z.array(
    z.object({ name: z.string(), value: z.coerce.number().int().nonnegative() }),
  ),
  branches: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      code: z.string(),
      users: z.coerce.number().int().nonnegative(),
      leads_this_week: z.coerce.number().int().nonnegative(),
    }),
  ),
  recent_activity: z.array(platformDealershipActivitySchema),
});

export type PlatformDealershipDetail = z.infer<typeof dealershipDetailSchema>;

export async function fetchPlatformDealershipDetail(organizationId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_platform_dealership_detail', {
    target_organization_id: organizationId,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return dealershipDetailSchema.parse(data);
}

const adminSummarySchema = z.object({
  organization: z.object({
    id: z.uuid(),
    name: z.string(),
    slug: z.string(),
    status: z.string(),
    deleted_at: z.string().nullable(),
    primary_phone: z.string().nullable(),
    contact_email: z.string().nullable(),
    country: z.string().nullable(),
    state: z.string().nullable(),
    city: z.string().nullable(),
    dealer_oem: z.string().nullable(),
    dealer_code: z.string().nullable(),
    sales_contact: z.string().nullable(),
    platform_notes: z.string().nullable(),
  }),
  plan: z.object({ id: z.uuid(), name: z.string(), active: z.boolean() }).nullable(),
  modules: z.array(
    z.object({
      module_id: z.uuid(),
      module_key: z.string(),
      name: z.string(),
      enabled: z.boolean(),
      valid_until: z.string().nullable(),
    }),
  ),
  credit_balance: z.coerce.number(),
  status_history: z.array(
    z.object({
      id: z.uuid(),
      from_status: z.string().nullable(),
      to_status: z.string(),
      reason: z.string().nullable(),
      created_at: z.string(),
      changed_by: z.string().nullable(),
    }),
  ),
  integrations: z.array(
    z.object({
      provider: z.string(),
      connections: z.coerce.number().int().nonnegative(),
      failing: z.coerce.number().int().nonnegative(),
    }),
  ),
  support: z.object({ id: z.uuid(), expires_at: z.string() }).nullable(),
});
export type PlatformDealershipAdminSummary = z.infer<typeof adminSummarySchema>;

/** The platform-side record: contacts, plan, modules, credits, status history. */
export async function fetchPlatformDealershipAdminSummary(
  organizationId: string,
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_platform_dealership_admin_summary', {
    target_organization_id: organizationId,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return adminSummarySchema.parse(data);
}
