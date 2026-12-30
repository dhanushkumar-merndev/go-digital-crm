import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import {
  SalesDocumentVersionConflictError,
  isSalesDocumentVersionConflict,
  salesStatusValue,
  type SalesDocumentKind,
  type SalesDocumentQuery,
} from './sales-document-query';

const nullableUuid = z.uuid().nullable();
const nullableString = z.string().nullable();

export const quotationItemSchema = z.object({
  item_type: z.string(),
  description: z.string(),
  quantity: z.coerce.number().positive(),
  unit_price: z.coerce.number().nonnegative(),
  adjustment: z.coerce.number(),
  // An Accessories line picked from the catalogue or a model pack (owner plan 2026-12-17); booking
  // copies these to the Accessories desk. A plain amount carries neither.
  accessory_id: z.uuid().nullish(),
  accessory_pack_id: z.uuid().nullish(),
  // Free at the quotation's showroom (owner decision 2026-12-18): the server prices it at nothing.
  free_offer: z.boolean().nullish(),
});
export type QuotationItem = z.infer<typeof quotationItemSchema>;

/**
 * The old car on a quotation. It is a payment, not a lower price: the total leaves it out and the
 * Exchange desk credits it to the booking when the car is taken in.
 */
export function quotationExchangeValue(items: QuotationItem[]) {
  return items.reduce(
    (total, item) => total + (item.item_type === 'EXCHANGE' ? Math.abs(item.adjustment) : 0),
    0,
  );
}

/** What the dealership gives away: not the old car, and not accessories that are free to everyone. */
export function quotationDiscount(items: QuotationItem[]) {
  return items.reduce(
    (total, item) =>
      item.item_type === 'EXCHANGE' || item.free_offer
        ? total
        : total + Math.abs(Math.min(item.adjustment, 0)),
    0,
  );
}

export const quotationRecordSchema = z.object({
  id: z.uuid(),
  organization_id: z.uuid(),
  branch_id: z.uuid(),
  team_id: nullableUuid,
  customer_id: z.uuid(),
  lead_id: nullableUuid,
  assigned_user_id: z.uuid(),
  quotation_number: z.string(),
  status: z.string(),
  current_version: z.coerce.number().int().positive(),
  version: z.coerce.number().int().positive(),
  total_amount: z.coerce.number().nonnegative(),
  approval_status: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
  customer_name: z.string(),
  phone: nullableString,
  branch_name: z.string(),
  team_name: nullableString,
  assigned_user_name: z.string(),
  interested_model: nullableString,
  items: z.array(quotationItemSchema),
});
export type QuotationRecord = z.infer<typeof quotationRecordSchema>;

export const bookingRecordSchema = z.object({
  id: z.uuid(),
  organization_id: z.uuid(),
  branch_id: z.uuid(),
  team_id: nullableUuid,
  customer_id: z.uuid(),
  lead_id: nullableUuid,
  quotation_id: nullableUuid,
  assigned_user_id: z.uuid(),
  booking_number: z.string(),
  quotation_number: nullableString,
  status: z.string(),
  booking_amount: z.coerce.number().positive(),
  total_value: z.coerce.number().nonnegative().nullable(),
  finance_required: z.boolean(),
  exchange_required: z.boolean(),
  expected_delivery_date: nullableString,
  version: z.coerce.number().int().positive(),
  created_at: z.string(),
  updated_at: z.string(),
  customer_name: z.string(),
  phone: nullableString,
  branch_name: z.string(),
  team_name: nullableString,
  assigned_user_name: z.string(),
  interested_model: nullableString,
  vehicle_variant: nullableString.optional(),
  colour: nullableString.optional(),
});
export type BookingRecord = z.infer<typeof bookingRecordSchema>;
export type SalesDocumentRecord = QuotationRecord | BookingRecord;

const quotationWorkspaceSchema = z.object({
  records: z.array(quotationRecordSchema),
  total: z.coerce.number().int().nonnegative(),
  kpis: z.object({
    open: z.coerce.number().int().nonnegative(),
    sent: z.coerce.number().int().nonnegative(),
    approval_required: z.coerce.number().int().nonnegative(),
    converted: z.coerce.number().int().nonnegative(),
    pipeline_value: z.coerce.number().nonnegative(),
  }),
});

const bookingWorkspaceSchema = z.object({
  records: z.array(bookingRecordSchema),
  total: z.coerce.number().int().nonnegative(),
  kpis: z.object({
    bookings: z.coerce.number().int().nonnegative(),
    booking_value: z.coerce.number().nonnegative(),
    awaiting_allocation: z.coerce.number().int().nonnegative(),
    delivery_this_week: z.coerce.number().int().nonnegative(),
    delivered: z.coerce.number().int().nonnegative(),
    pending: z.coerce.number().int().nonnegative().optional(),
    confirmed: z.coerce.number().int().nonnegative().optional(),
    ready_for_delivery: z.coerce.number().int().nonnegative().optional(),
    delivered_this_month: z.coerce.number().int().nonnegative().optional(),
  }),
});

export type QuotationWorkspaceResult = z.infer<typeof quotationWorkspaceSchema>;
export type BookingWorkspaceResult = z.infer<typeof bookingWorkspaceSchema>;
export type SalesDocumentWorkspaceResult = QuotationWorkspaceResult | BookingWorkspaceResult;

export type SalesDocumentPermissions = {
  organizationId: string;
  scopeKey: string;
  canManage: boolean;
  canApprove: boolean;
};

export async function fetchSalesDocumentPermissions(
  kind: SalesDocumentKind,
): Promise<SalesDocumentPermissions> {
  const supabase = createClient();
  const contextResponse = await supabase.rpc('get_access_context');
  if (contextResponse.error) throw contextResponse.error;
  const context = contextResponse.data as {
    destination?: string;
    organization_id?: string;
    role_key?: string;
    data_scope?: string;
  } | null;
  if (context?.destination !== 'CRM' || !context.organization_id)
    throw new Error('CRM_ACCESS_CONTEXT_UNAVAILABLE');
  const resource = kind === 'quotations' ? 'quotation' : 'booking';
  const [viewResponse, manageResponse, approvalResponse] = await Promise.all([
    supabase.rpc('authorize_action', {
      target_organization_id: context.organization_id,
      target_permission: `${resource}.view`,
      target_branch_id: null,
    }),
    supabase.rpc('authorize_action', {
      target_organization_id: context.organization_id,
      target_permission: `${resource}.manage`,
      target_branch_id: null,
    }),
    supabase.rpc('authorize_action', {
      target_organization_id: context.organization_id,
      target_permission: 'approval.decide',
      target_branch_id: null,
    }),
  ]);
  const failed = [viewResponse, manageResponse, approvalResponse].find(
    (response) => response.error,
  );
  if (failed?.error) throw failed.error;
  if (!viewResponse.data && !manageResponse.data)
    throw new Error(`${resource.toUpperCase()}_VIEW_PERMISSION_REQUIRED`);
  return {
    organizationId: context.organization_id,
    scopeKey: `${context.role_key ?? 'unknown'}:${context.data_scope ?? 'unknown'}`,
    canManage: Boolean(manageResponse.data),
    canApprove: kind === 'quotations' && Boolean(approvalResponse.data),
  };
}

export function fetchSalesDocumentWorkspace(
  kind: 'quotations',
  query: SalesDocumentQuery,
  signal?: AbortSignal,
): Promise<QuotationWorkspaceResult>;
export function fetchSalesDocumentWorkspace(
  kind: 'bookings',
  query: SalesDocumentQuery,
  signal?: AbortSignal,
): Promise<BookingWorkspaceResult>;
export function fetchSalesDocumentWorkspace(
  kind: SalesDocumentKind,
  query: SalesDocumentQuery,
  signal?: AbortSignal,
): Promise<SalesDocumentWorkspaceResult>;
export async function fetchSalesDocumentWorkspace(
  kind: SalesDocumentKind,
  query: SalesDocumentQuery,
  signal?: AbortSignal,
): Promise<SalesDocumentWorkspaceResult> {
  const request = createClient().rpc(
    kind === 'quotations' ? 'get_quotation_workspace_page' : 'get_sales_booking_workspace_page',
    {
      target_search: query.search,
      target_status: salesStatusValue(query.status),
      target_page: query.page,
      target_page_size: query.pageSize,
      target_sort: query.sort,
      ...(kind === 'bookings'
        ? {
            target_model: query.model || null,
            target_branch_id: query.branchId || null,
            target_from_date: query.fromDate || null,
            target_to_date: query.toDate || null,
          }
        : {}),
    },
  );
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return kind === 'quotations'
    ? quotationWorkspaceSchema.parse(data)
    : bookingWorkspaceSchema.parse(data);
}

const bookingFilterOptionsSchema = z.object({
  branches: z.array(z.object({ id: z.uuid(), name: z.string() })),
  models: z.array(z.string()),
});
export type BookingFilterOptions = z.infer<typeof bookingFilterOptionsSchema>;

export async function fetchBookingFilterOptions(signal?: AbortSignal) {
  const request = createClient().rpc('get_sales_booking_filter_options');
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return bookingFilterOptionsSchema.parse(data);
}

const quotationLeadOptionSchema = z.object({
  lead_id: z.uuid(),
  customer_id: z.uuid(),
  branch_id: z.uuid(),
  team_id: nullableUuid,
  assigned_user_id: nullableUuid,
  customer_name: z.string(),
  phone: nullableString,
  interested_model: nullableString,
  branch_name: z.string(),
  lifecycle_status: z.string(),
  updated_at: z.string(),
});
export type QuotationLeadOption = z.infer<typeof quotationLeadOptionSchema>;

export async function fetchQuotationLeadOptions(
  search = '',
  signal?: AbortSignal,
  page: { offset: number; limit: number } = { offset: 0, limit: 25 },
) {
  const request = createClient().rpc('get_quotation_lead_options', {
    target_search: search.trim().slice(0, 160),
    target_limit: page.limit,
    target_offset: page.offset,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return z.array(quotationLeadOptionSchema).parse(data);
}

const quotationVehicleOptionsSchema = z.object({
  models: z.array(z.string()),
  variants: z.array(z.string()),
  colors: z.array(z.string()),
});
export type QuotationVehicleOptions = z.infer<typeof quotationVehicleOptionsSchema>;

export async function fetchQuotationVehicleOptions(branchId: string, signal?: AbortSignal) {
  if (!branchId) return { models: [], variants: [], colors: [] };
  const request = createClient().rpc('get_stock_check_filter_options', {
    target_branch_id: branchId,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return quotationVehicleOptionsSchema.parse(data);
}

const quotationRulesSchema = z.object({
  /** Without an Exchange desk the old car's value lowers the price and counts as a discount. */
  exchange_desk: z.boolean(),
  limit_by_role: z.boolean(),
  limit_amount: z.coerce.number().nullable(),
  limit_percent: z.coerce.number(),
  owner_over: z.coerce.number().nullable(),
});
export type QuotationRules = z.infer<typeof quotationRulesSchema>;

/** How much discount this person may give at the branch, and who takes the old car. */
export async function fetchQuotationRules(branchId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_quotation_rules', { target_branch_id: branchId });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return quotationRulesSchema.parse(data);
}

const quotationVariantPricingSchema = z.object({
  ex_showroom_price: z.coerce.number().nullable().optional(),
  insurance_amount: z.coerce.number().nullable().optional(),
  registration_amount: z.coerce.number().nullable().optional(),
});
export type QuotationVariantPricing = z.infer<typeof quotationVariantPricingSchema>;

/** Price-list defaults for one variant; `{}` when the tenant has not set any. */
export async function fetchQuotationVariantPricing(
  branchId: string,
  model: string,
  variant: string,
  signal?: AbortSignal,
) {
  if (!branchId || !model.trim() || !variant.trim()) return {};
  const request = createClient().rpc('get_quotation_variant_pricing', {
    target_branch_id: branchId,
    target_model: model.trim(),
    target_variant: variant.trim(),
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return quotationVariantPricingSchema.parse(data);
}

const bookingQuotationOptionSchema = z.object({
  quotation_id: z.uuid(),
  quotation_number: z.string(),
  customer_id: z.uuid(),
  lead_id: nullableUuid,
  branch_id: z.uuid(),
  team_id: nullableUuid,
  assigned_user_id: z.uuid(),
  version: z.coerce.number().int().positive(),
  total_amount: z.coerce.number().positive(),
  exchange_value: z.coerce.number().nonnegative().default(0),
  customer_name: z.string(),
  phone: nullableString,
  interested_model: nullableString,
  branch_name: z.string(),
  updated_at: z.string(),
});
export type BookingQuotationOption = z.infer<typeof bookingQuotationOptionSchema>;

export async function fetchBookingQuotationOptions(search = '', signal?: AbortSignal) {
  const request = createClient().rpc('get_booking_quotation_options', {
    target_search: search.trim().slice(0, 160),
    target_limit: 25,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return z.array(bookingQuotationOptionSchema).parse(data);
}

const mutationResultSchema = z.object({
  id: z.uuid(),
  version: z.coerce.number().int().positive(),
  status: z.string(),
  replayed: z.boolean(),
  approval_status: z.string().optional(),
  current_version: z.coerce.number().int().positive().optional(),
  total_amount: z.coerce.number().nonnegative().optional(),
  booking_number: z.string().optional(),
  quotation_id: z.uuid().optional(),
  expected_delivery_date: nullableString.optional(),
});

async function parseMutation<T>(request: PromiseLike<{ data: unknown; error: unknown }>, kind: T) {
  const { data, error } = await request;
  if (error) {
    if (isSalesDocumentVersionConflict(error))
      throw new SalesDocumentVersionConflictError(kind === 'quotation' ? 'quotation' : 'booking');
    throw error;
  }
  return mutationResultSchema.parse(data);
}

export type SaveQuotationInput = {
  quotationId: string | null;
  expectedVersion: number | null;
  leadId: string;
  items: QuotationItem[];
  requestId: string;
};

export async function saveQuotation(input: SaveQuotationInput) {
  return parseMutation(
    createClient().rpc('save_quotation', {
      target_quotation_id: input.quotationId,
      expected_version: input.expectedVersion,
      target_lead_id: input.leadId,
      target_items: input.items,
      target_request_id: input.requestId,
    }),
    'quotation',
  );
}

export async function transitionQuotation(input: {
  quotationId: string;
  expectedVersion: number;
  status: string;
  reason: string;
  requestId: string;
}) {
  return parseMutation(
    createClient().rpc('transition_quotation_status', {
      target_quotation_id: input.quotationId,
      expected_version: input.expectedVersion,
      target_status: input.status,
      change_reason: input.reason || null,
      target_request_id: input.requestId,
    }),
    'quotation',
  );
}

export async function decideQuotationApproval(input: {
  quotationId: string;
  expectedVersion: number;
  decision: 'APPROVED' | 'REJECTED';
  comment: string;
  requestId: string;
}) {
  return parseMutation(
    createClient().rpc('decide_quotation_approval', {
      target_quotation_id: input.quotationId,
      expected_version: input.expectedVersion,
      target_decision: input.decision,
      decision_comment: input.comment || null,
      target_request_id: input.requestId,
    }),
    'quotation',
  );
}

export async function createBooking(input: {
  quotationId: string;
  expectedQuotationVersion: number;
  bookingAmount: number;
  financeRequired: boolean;
  exchangeRequired: boolean;
  expectedDeliveryDate: string | null;
  requestId: string;
  /** The car the customer bought; Inventory matches free cars against it. */
  variantId?: string | null;
  color?: string | null;
}) {
  return parseMutation(
    createClient().rpc('create_booking_from_quotation', {
      target_quotation_id: input.quotationId,
      expected_quotation_version: input.expectedQuotationVersion,
      target_booking_amount: input.bookingAmount,
      target_finance_required: input.financeRequired,
      target_exchange_required: input.exchangeRequired,
      target_expected_delivery_date: input.expectedDeliveryDate,
      target_request_id: input.requestId,
      target_variant_id: input.variantId ?? null,
      target_color: input.color?.trim() || null,
    }),
    'booking',
  );
}

const bookingVariantOptionsSchema = z.object({
  suggested_variant_id: nullableUuid,
  variants: z.array(z.object({ id: z.uuid(), label: z.string(), colors: z.array(z.string()) })),
});
export type BookingVariantOptions = z.infer<typeof bookingVariantOptionsSchema>;

/** Variants and in-stock colours for "Create booking", with the quotation's variant suggested. */
export async function fetchBookingVariantOptions(quotationId: string | null, signal?: AbortSignal) {
  const request = createClient().rpc('get_booking_variant_options', {
    target_quotation_id: quotationId,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return bookingVariantOptionsSchema.parse(data);
}

const leadBookableQuotationSchema = z.object({
  id: z.uuid(),
  quotation_number: z.string(),
  status: z.enum(['DRAFT', 'SENT', 'ACCEPTED']),
  version: z.coerce.number().int().positive(),
  total_amount: z.coerce.number().positive(),
  exchange_value: z.coerce.number().nonnegative().default(0),
});
export type LeadBookableQuotation = z.infer<typeof leadBookableQuotationSchema>;

/**
 * One lead's quotations that `quick_book_lead` can finish as a booking. Drafts
 * and sent quotations are included because quick booking sends and accepts
 * them in the same save; anything awaiting or refused approval is not.
 */
export async function fetchLeadBookableQuotations(leadId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_lead_bookable_quotations', { target_lead_id: leadId });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return z.array(leadBookableQuotationSchema).parse(data ?? []);
}

/**
 * Books a lead from any quotation state in one transaction: new pricing
 * (`items` without a quotation), a draft (optionally re-priced), a sent or an
 * accepted quotation.
 */
export async function quickBookLead(input: {
  leadId: string;
  quotationId: string | null;
  expectedQuotationVersion: number | null;
  items: QuotationItem[] | null;
  bookingAmount: number;
  financeRequired: boolean;
  exchangeRequired: boolean;
  expectedDeliveryDate: string | null;
  requestId: string;
  variantId?: string | null;
  color?: string | null;
}) {
  return parseMutation(
    createClient().rpc('quick_book_lead', {
      target_lead_id: input.leadId,
      target_quotation_id: input.quotationId,
      expected_quotation_version: input.expectedQuotationVersion,
      target_items: input.items,
      target_booking_amount: input.bookingAmount,
      target_finance_required: input.financeRequired,
      target_exchange_required: input.exchangeRequired,
      target_expected_delivery_date: input.expectedDeliveryDate,
      target_request_id: input.requestId,
      target_variant_id: input.variantId ?? null,
      target_color: input.color?.trim() || null,
    }),
    'booking',
  );
}

export async function transitionBooking(input: {
  bookingId: string;
  expectedVersion: number;
  status: string;
  reason: string;
  expectedDeliveryDate: string | null;
  requestId: string;
}) {
  return parseMutation(
    createClient().rpc('transition_booking_status', {
      target_booking_id: input.bookingId,
      expected_version: input.expectedVersion,
      target_status: input.status,
      change_reason: input.reason || null,
      target_expected_delivery_date: input.expectedDeliveryDate,
      target_request_id: input.requestId,
    }),
    'booking',
  );
}

const quotationApprovalSummarySchema = z.object({
  pending: z.coerce.number().int().nonnegative(),
  waiting_over_day: z.coerce.number().int().nonnegative(),
  approved_today: z.coerce.number().int().nonnegative(),
  rejected_today: z.coerce.number().int().nonnegative(),
  discount_requested: z.coerce.number().nonnegative(),
});

export type QuotationApprovalSummary = z.infer<typeof quotationApprovalSummarySchema>;

/** The Approvals tiles: the whole pending queue in the caller's scope and today's decisions. */
export async function fetchQuotationApprovalSummary(signal?: AbortSignal) {
  const request = createClient().rpc('get_quotation_approval_summary', {
    target_timezone: 'Asia/Kolkata',
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return quotationApprovalSummarySchema.parse(data);
}
