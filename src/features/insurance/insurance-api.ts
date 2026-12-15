import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { readRpc } from '@/lib/supabase/read-rpc';

// The Insurance desk (owner plan 2026-12-15, docs/insurance/README.md): reads and writes go through
// the insurance RPCs only. Payout figures arrive only for the Insurance Manager.

const count = z.coerce.number().int().nonnegative();
const money = z.coerce.number().nullable();
const nullableString = z.string().nullable();
const version = z.coerce.number().int().positive();

export const caseStatuses = [
  'QUOTE_PENDING',
  'QUOTE_SHARED',
  'CUSTOMER_ACCEPTED',
  'PROPOSAL_SUBMITTED',
  'POLICY_ISSUED',
  'OWN_POLICY',
  'CANCELLED',
] as const;
export type InsuranceCaseStatus = (typeof caseStatuses)[number];
export const caseStatusLabels: Record<InsuranceCaseStatus, string> = {
  QUOTE_PENDING: 'Quotes to get',
  QUOTE_SHARED: 'Quotes shared',
  CUSTOMER_ACCEPTED: 'Customer accepted',
  PROPOSAL_SUBMITTED: 'Proposal sent',
  POLICY_ISSUED: 'Policy issued',
  OWN_POLICY: 'Own policy checked',
  CANCELLED: 'Cancelled',
};
export const caseStatusVariant: Record<
  InsuranceCaseStatus,
  'warning' | 'info' | 'success' | 'secondary' | 'indigo' | 'violet' | 'teal'
> = {
  QUOTE_PENDING: 'warning',
  QUOTE_SHARED: 'info',
  CUSTOMER_ACCEPTED: 'indigo',
  PROPOSAL_SUBMITTED: 'violet',
  POLICY_ISSUED: 'success',
  OWN_POLICY: 'teal',
  CANCELLED: 'secondary',
};
export const insuredStatuses: readonly InsuranceCaseStatus[] = ['POLICY_ISSUED', 'OWN_POLICY'];

export const caseViews = [
  'MINE',
  'UNASSIGNED',
  'ATTENTION',
  'QUOTES',
  'WAITING',
  'PROPOSAL',
  'ISSUED',
  'OWN',
  'CLOSED',
  'ALL',
] as const;
export type InsuranceCaseView = (typeof caseViews)[number];
export const caseViewLabels: Record<InsuranceCaseView, string> = {
  MINE: 'My cases',
  UNASSIGNED: 'Not taken',
  ATTENTION: 'Needs action',
  QUOTES: 'Quotes to get',
  WAITING: 'Waiting on customer',
  PROPOSAL: 'Proposal',
  ISSUED: 'Issued',
  OWN: 'Own policy',
  CLOSED: 'Closed',
  ALL: 'All',
};

export const caseSorts = [
  'action:asc',
  'updated:desc',
  'created:desc',
  'created:asc',
  'delivery:asc',
  'premium:desc',
] as const;
export type InsuranceCaseSort = (typeof caseSorts)[number];

export const buyerTypes = ['INDIVIDUAL', 'COMPANY'] as const;
export type InsuranceBuyerType = (typeof buyerTypes)[number];
export const buyerTypeLabels: Record<InsuranceBuyerType, string> = {
  INDIVIDUAL: 'Individual',
  COMPANY: 'Company',
};

export const docGroups = ['INDIVIDUAL', 'COMPANY', 'NCB_TRANSFER', 'OWN_POLICY'] as const;
export type InsuranceDocGroup = (typeof docGroups)[number];
export const docGroupLabels: Record<InsuranceDocGroup, string> = {
  INDIVIDUAL: 'Individual KYC',
  COMPANY: 'Company KYC',
  NCB_TRANSFER: 'No-claim bonus transfer',
  OWN_POLICY: "Customer's own policy",
};

export const ncbSources = ['NONE', 'EXCHANGE', 'OLD_CAR'] as const;
export type NcbSource = (typeof ncbSources)[number];
export const ncbSourceLabels: Record<NcbSource, string> = {
  NONE: 'No NCB',
  EXCHANGE: 'From the car given in exchange',
  OLD_CAR: 'From a car the customer sold',
};

export const paymentModes = ['DEALER_COLLECTED', 'CUSTOMER_DIRECT', 'FINANCE_FUNDED'] as const;
export type PaymentMode = (typeof paymentModes)[number];
export const paymentModeLabels: Record<PaymentMode, string> = {
  DEALER_COLLECTED: 'Collected by the dealership',
  CUSTOMER_DIRECT: 'Customer paid the insurer',
  FINANCE_FUNDED: 'Funded in the loan',
};

export const endorsementTypes = [
  'HYPOTHECATION',
  'NAME',
  'ADDRESS',
  'CHASSIS_ENGINE',
  'OTHER',
] as const;
export type EndorsementType = (typeof endorsementTypes)[number];
export const endorsementTypeLabels: Record<EndorsementType, string> = {
  HYPOTHECATION: 'Add loan bank (hypothecation)',
  NAME: 'Name correction',
  ADDRESS: 'Address correction',
  CHASSIS_ENGINE: 'Chassis / engine correction',
  OTHER: 'Other',
};

export const insurerTypes = ['PRIVATE', 'PUBLIC_SECTOR', 'OTHER'] as const;
export type InsurerType = (typeof insurerTypes)[number];
export const insurerTypeLabels: Record<InsurerType, string> = {
  PRIVATE: 'Private',
  PUBLIC_SECTOR: 'Public sector',
  OTHER: 'Other',
};

export const renewalStatuses = ['DUE', 'CONTACTED', 'QUOTED', 'RENEWED', 'LOST'] as const;
export type RenewalStatus = (typeof renewalStatuses)[number];
export const renewalStatusLabels: Record<RenewalStatus, string> = {
  DUE: 'Due',
  CONTACTED: 'Contacted',
  QUOTED: 'Quote sent',
  RENEWED: 'Renewed',
  LOST: 'Lost',
};
export const renewalViews = ['DUE_30', 'DUE_60', 'OVERDUE', 'RENEWED', 'LOST', 'ALL'] as const;
export type RenewalView = (typeof renewalViews)[number];
export const renewalViewLabels: Record<RenewalView, string> = {
  DUE_30: 'Due in 30 days',
  DUE_60: 'Due in 31–60 days',
  OVERDUE: 'Overdue',
  RENEWED: 'Renewed',
  LOST: 'Lost',
  ALL: 'All',
};

const branchSchema = z.object({ id: z.uuid(), name: z.string() });
export type InsuranceBranch = z.infer<typeof branchSchema>;
const namedSchema = z.object({ id: z.uuid(), name: z.string() });

// ------------------------------------------------------------------ case list
const caseRowSchema = z.object({
  id: z.uuid(),
  status: z.enum(caseStatuses),
  version,
  priority: z.string(),
  case_number: z.string(),
  branch_id: z.uuid(),
  branch_name: nullableString,
  booking_id: z.uuid(),
  booking_number: z.string(),
  booking_status: z.string(),
  lead_id: z.uuid().nullable(),
  expected_delivery_date: nullableString,
  customer_id: z.uuid(),
  customer_name: z.string(),
  customer_phone: nullableString,
  consultant_name: nullableString,
  vehicle: nullableString,
  buyer_type: z.enum(buyerTypes),
  own_policy: z.boolean(),
  insurer: nullableString,
  quote_count: count,
  premium: money,
  policy_number: nullableString,
  od_end: nullableString,
  docs_total: count,
  docs_done: count,
  docs_rejected: count,
  assigned_user_id: z.uuid().nullable(),
  assigned_user_name: nullableString,
  due_at: nullableString,
  next_followup_at: nullableString,
  attention: nullableString,
  insured: z.boolean(),
  close_reason: nullableString,
  created_at: z.string(),
  updated_at: z.string(),
  last_activity_at: nullableString,
});
export type InsuranceCaseRow = z.infer<typeof caseRowSchema>;

const casePageSchema = z.object({
  total: count,
  view_counts: z.record(z.string(), count),
  kpis: z.object({
    open: count,
    quotes_to_send: count,
    waiting_customer: count,
    proposal: count,
    due_before_delivery: count,
    issued_month: count,
    issued_month_premium: z.coerce.number(),
  }),
  is_lead: z.boolean(),
  can_manage: z.boolean(),
  viewer_id: z.uuid(),
  branches: z.array(branchSchema),
  insurers: z.array(namedSchema),
  rows: z.array(caseRowSchema),
});
export type InsuranceCasePage = z.infer<typeof casePageSchema>;

export type InsuranceCaseQuery = {
  view: InsuranceCaseView;
  branchId: string;
  insurerId: string;
  assignee: string;
  search: string;
  from: string;
  to: string;
  sort: InsuranceCaseSort;
  page: number;
  pageSize: 25 | 50 | 100;
};

export async function fetchInsuranceCases(query: InsuranceCaseQuery, signal?: AbortSignal) {
  const request = createClient().rpc('get_insurance_case_page', {
    target_view: query.view,
    target_branch_id: query.branchId || null,
    target_insurer_id: query.insurerId || null,
    target_assignee: query.assignee || null,
    target_search: query.search.trim() || null,
    target_from_date: query.from || null,
    target_to_date: query.to || null,
    target_sort: query.sort,
    page_number: query.page,
    page_size: query.pageSize,
  });
  return casePageSchema.parse(await readRpc(request, signal));
}

// ------------------------------------------------------------------ one case
const documentStatuses = ['MISSING', 'RECEIVED', 'VERIFIED', 'REJECTED'] as const;
export type InsuranceDocumentStatus = (typeof documentStatuses)[number];

const documentSchema = z.object({
  id: z.uuid(),
  document_type: z.string(),
  doc_group: z.enum(docGroups),
  required: z.boolean(),
  status: z.enum(documentStatuses),
  version,
  object_file_id: z.uuid().nullable(),
  file_name: nullableString,
  mime_type: nullableString,
  seen_offline: z.boolean(),
  reject_reason: nullableString,
  uploaded_at: nullableString,
  uploaded_by_name: nullableString,
  verified_at: nullableString,
  verified_by_name: nullableString,
});
export type InsuranceDocument = z.infer<typeof documentSchema>;

const quoteAddonSchema = z.object({ code: z.string(), premium: z.coerce.number() });
const quoteSchema = z.object({
  id: z.uuid(),
  insurer_id: z.uuid().nullable(),
  insurer_name: z.string(),
  quote_reference: nullableString,
  idv: money,
  od_premium: z.coerce.number(),
  tp_premium: z.coerce.number(),
  pa_premium: z.coerce.number(),
  addon_premium: z.coerce.number(),
  addons: z.array(quoteAddonSchema),
  ncb_percent: z.coerce.number(),
  discount_amount: z.coerce.number(),
  gst_amount: z.coerce.number(),
  total_premium: z.coerce.number(),
  valid_until: nullableString,
  expired: z.boolean(),
  status: z.enum(['ACTIVE', 'CHOSEN', 'WITHDRAWN']),
  shared_at: nullableString,
  version,
  created_at: z.string(),
  chosen: z.boolean(),
});
export type InsuranceQuote = z.infer<typeof quoteSchema>;

const endorsementSchema = z.object({
  id: z.uuid(),
  endorsement_type: z.enum(endorsementTypes),
  details: nullableString,
  status: z.enum(['REQUESTED', 'DONE', 'CANCELLED']),
  endorsement_number: nullableString,
  file_id: z.uuid().nullable(),
  file_name: nullableString,
  requested_at: z.string(),
  requested_by_name: nullableString,
  completed_at: nullableString,
  version,
});
export type InsuranceEndorsement = z.infer<typeof endorsementSchema>;

const eventSchema = z.object({
  id: z.uuid(),
  event: z.string(),
  from_status: nullableString,
  to_status: nullableString,
  note: nullableString,
  metadata: z.record(z.string(), z.unknown()).nullable(),
  created_at: z.string(),
  actor_name: nullableString,
});
export type InsuranceEvent = z.infer<typeof eventSchema>;

const coverOptionSchema = z.object({
  code: z.string(),
  name: z.string(),
  kind: z.enum(['SECTION', 'ADDON']),
  mandatory: z.boolean(),
  description: nullableString,
});
export type InsuranceCoverOption = z.infer<typeof coverOptionSchema>;

const carSchema = z
  .object({
    stock_unit_id: z.uuid().nullable().optional(),
    vin: nullableString.optional(),
    chassis_number: nullableString.optional(),
    engine_number: nullableString.optional(),
    color: nullableString.optional(),
  })
  .nullable();

const caseDetailSchema = z.object({
  id: z.uuid(),
  organization_id: z.uuid(),
  status: z.enum(caseStatuses),
  version,
  priority: z.string(),
  case_number: z.string(),
  branch_id: z.uuid(),
  branch_name: z.string(),
  assigned_user_id: z.uuid().nullable(),
  assigned_user_name: nullableString,
  claimed_at: nullableString,
  due_at: nullableString,
  next_followup_at: nullableString,
  followup_note: nullableString,
  notes: nullableString,
  documents_requested_at: nullableString,
  created_at: z.string(),
  updated_at: z.string(),
  close_reason: nullableString,
  closed_at: nullableString,
  insured: z.boolean(),
  buyer_type: z.enum(buyerTypes),
  own_policy: z.boolean(),
  booking: z.object({
    id: z.uuid(),
    booking_number: z.string(),
    status: z.string(),
    total_value: money,
    expected_delivery_date: nullableString,
    lead_id: z.uuid().nullable(),
    created_at: z.string(),
    color: nullableString,
    exchange_required: z.boolean(),
    consultant_id: z.uuid().nullable(),
    consultant_name: nullableString,
    vehicle: nullableString,
  }),
  customer: z.object({
    id: z.uuid(),
    name: z.string(),
    phone: nullableString,
    email: nullableString,
  }),
  car: z.object({
    allocated: carSchema,
    chassis_number: nullableString,
    engine_number: nullableString,
  }),
  loan: z.object({
    bank: nullableString,
    finance_status: nullableString,
    on_policy: z.boolean(),
    policy_bank: nullableString,
    pending: z.boolean(),
  }),
  quoted_premium: money,
  chosen_quote_id: z.uuid().nullable(),
  covers: z.array(z.string()),
  option_form: z.object({
    at: nullableString,
    file_id: z.uuid().nullable(),
    cis_given_at: nullableString,
  }),
  kyc_reference: nullableString,
  ncb: z.object({
    percent: money,
    source: z.enum(ncbSources),
    previous_insurer: nullableString,
    previous_policy_number: nullableString,
  }),
  premium: z.object({
    idv: money,
    od: money,
    tp: money,
    pa: money,
    addons: money,
    gst: money,
    total: money,
  }),
  payment: z.object({
    amount: money,
    mode: z.enum(paymentModes).nullable(),
    reference: nullableString,
    paid_at: nullableString,
  }),
  proposal: z.object({
    number: nullableString,
    submitted_at: nullableString,
    cover_note_number: nullableString,
  }),
  policy: z.object({
    insurer_id: z.uuid().nullable(),
    insurer: nullableString,
    number: nullableString,
    start: nullableString,
    od_end: nullableString,
    tp_end: nullableString,
    file_id: z.uuid().nullable(),
    issued_at: nullableString,
    file_name: nullableString,
  }),
  settings: z
    .object({
      tp_term_years: z.coerce.number().int(),
      od_term_years: z.coerce.number().int(),
      renewal_window_days: z.coerce.number().int(),
    })
    .nullable(),
  cover_options: z.array(coverOptionSchema),
  payout: z
    .object({
      percent: money,
      expected: money,
      received: money,
      received_at: nullableString,
      reference: nullableString,
      insurer_percent: money,
    })
    .nullable(),
  documents: z.array(documentSchema),
  quotes: z.array(quoteSchema),
  endorsements: z.array(endorsementSchema),
  events: z.array(eventSchema),
  permissions: z.object({
    is_lead: z.boolean(),
    can_work: z.boolean(),
    can_take: z.boolean(),
    can_upload: z.boolean(),
    can_download: z.boolean(),
  }),
});
export type InsuranceCaseDetail = z.infer<typeof caseDetailSchema>;

export async function fetchInsuranceCase(caseId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_insurance_case_detail', { target_case_id: caseId });
  return caseDetailSchema.parse(await readRpc(request, signal));
}

export async function fetchInsuranceAssignees(branchId: string | null, signal?: AbortSignal) {
  const request = createClient().rpc('get_insurance_assignees', { target_branch_id: branchId });
  return z
    .array(z.object({ id: z.uuid(), name: z.string(), role: nullableString, open_cases: count }))
    .parse((await readRpc(request, signal)) ?? []);
}

// ------------------------------------------------------------------ insurers and settings
const insurerSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  insurer_type: z.enum(insurerTypes),
  branch_ids: z.array(z.uuid()).nullable(),
  branch_names: nullableString,
  addons_offered: z.array(z.string()),
  contact_name: nullableString,
  contact_phone: nullableString,
  contact_email: nullableString,
  notes: nullableString,
  active: z.boolean(),
  version,
  payout_percent: money,
  quotes: count,
  chosen: count,
  policies: count,
  premium: z.coerce.number(),
  win_rate: money,
  avg_days_to_issue: money,
});
export type InsuranceInsurer = z.infer<typeof insurerSchema>;

const insurersSchema = z.object({
  is_lead: z.boolean(),
  branches: z.array(branchSchema),
  addons: z.array(z.object({ code: z.string(), name: z.string() })),
  rows: z.array(insurerSchema),
});
export type InsuranceInsurers = z.infer<typeof insurersSchema>;

export async function fetchInsuranceInsurers(includeInactive: boolean, signal?: AbortSignal) {
  const request = createClient().rpc('get_insurance_insurers', {
    include_inactive: includeInactive,
  });
  return insurersSchema.parse(await readRpc(request, signal));
}

const settingsSchema = z.object({
  is_lead: z.boolean(),
  terms: z.object({
    tp_term_years: z.coerce.number().int(),
    od_term_years: z.coerce.number().int(),
    renewal_window_days: z.coerce.number().int(),
    version,
  }),
  covers: z.array(
    z.object({
      id: z.uuid(),
      code: z.string(),
      name: z.string(),
      kind: z.enum(['SECTION', 'ADDON']),
      mandatory: z.boolean(),
      description: nullableString,
      sort_order: z.coerce.number().int(),
      active: z.boolean(),
      version,
    }),
  ),
  document_types: z.array(
    z.object({
      id: z.uuid(),
      doc_group: z.enum(docGroups),
      name: z.string(),
      required: z.boolean(),
      sort_order: z.coerce.number().int(),
      active: z.boolean(),
      version,
    }),
  ),
});
export type InsuranceSettings = z.infer<typeof settingsSchema>;

export async function fetchInsuranceSettings(signal?: AbortSignal) {
  const request = createClient().rpc('get_insurance_settings');
  return settingsSchema.parse(await readRpc(request, signal));
}

// ------------------------------------------------------------------ dashboard
const dashboardSchema = z.object({
  period: z.object({ from: z.string(), to: z.string() }),
  is_lead: z.boolean(),
  branches: z.array(branchSchema),
  kpis: z.object({
    open: count,
    mine_open: count,
    unassigned: count,
    quotes_to_send: count,
    waiting_customer: count,
    proposal: count,
    due_before_delivery: count,
    needs_action: count,
    issued_count: count,
    issued_premium: z.coerce.number(),
    own_policy_count: count,
    dealer_insured_percent: money,
    renewals_due: count,
    avg_days_to_issue: money,
  }),
  attention: z.array(
    z.object({
      id: z.uuid(),
      case_number: z.string(),
      customer_name: z.string(),
      status: z.enum(caseStatuses),
      reason: z.string(),
      assigned_user_name: nullableString,
      expected_delivery_date: nullableString,
    }),
  ),
  funnel: z.array(z.object({ stage: z.string(), value: count })),
  status_counts: z.record(z.string(), count),
  insurers: z.array(z.object({ insurer: z.string(), policies: count, premium: z.coerce.number() })),
  addons: z.array(z.object({ code: z.string(), name: z.string(), policies: count })),
  daily: z.array(
    z.object({
      day: z.string(),
      opened: count,
      issued: count,
      premium: z.coerce.number(),
    }),
  ),
  team: z
    .array(
      z.object({
        user_id: z.uuid(),
        name: nullableString,
        open: count,
        needs_action: count,
        issued: count,
        premium: z.coerce.number(),
      }),
    )
    .nullable(),
  payout: z
    .object({
      expected: z.coerce.number(),
      received: z.coerce.number(),
      pending_cases: count,
    })
    .nullable(),
});
export type InsuranceDashboard = z.infer<typeof dashboardSchema>;

export async function fetchInsuranceDashboard(
  input: { from?: string; to?: string; branchId?: string },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_insurance_dashboard', {
    target_from_date: input.from || null,
    target_to_date: input.to || null,
    target_branch_id: input.branchId || null,
  });
  return dashboardSchema.parse(await readRpc(request, signal));
}

// ------------------------------------------------------------------ renewals
const renewalRowSchema = z.object({
  id: z.uuid(),
  case_id: z.uuid(),
  status: z.enum(renewalStatuses),
  version,
  due_date: z.string(),
  days_left: z.coerce.number().int(),
  case_number: z.string(),
  booking_number: z.string(),
  branch_name: nullableString,
  customer_id: z.uuid(),
  customer_name: z.string(),
  customer_phone: nullableString,
  vehicle: nullableString,
  current_insurer: nullableString,
  policy_number: nullableString,
  last_premium: money,
  idv: money,
  assigned_user_id: z.uuid().nullable(),
  assigned_user_name: nullableString,
  can_work: z.boolean(),
  contacted_at: nullableString,
  quoted_insurer: nullableString,
  quoted_premium: money,
  renewed_insurer: nullableString,
  renewed_policy_number: nullableString,
  renewed_premium: money,
  renewed_od_end: nullableString,
  renewed_at: nullableString,
  lost_reason: nullableString,
  next_followup_at: nullableString,
  followup_note: nullableString,
  updated_at: z.string(),
});
export type InsuranceRenewalRow = z.infer<typeof renewalRowSchema>;

const renewalPageSchema = z.object({
  total: count,
  is_lead: z.boolean(),
  can_manage: z.boolean(),
  viewer_id: z.uuid(),
  view_counts: z.record(z.string(), count),
  kpis: z.object({
    due_30: count,
    overdue: count,
    contacted: count,
    renewed: count,
    renewal_rate: money,
    renewed_premium: z.coerce.number(),
  }),
  branches: z.array(branchSchema),
  rows: z.array(renewalRowSchema),
});
export type InsuranceRenewalPage = z.infer<typeof renewalPageSchema>;

export async function fetchInsuranceRenewals(
  input: {
    view: RenewalView;
    branchId: string;
    search: string;
    page: number;
    pageSize: 25 | 50 | 100;
  },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_insurance_renewals_page', {
    target_view: input.view,
    target_branch_id: input.branchId || null,
    target_search: input.search.trim() || null,
    page_number: input.page,
    page_size: input.pageSize,
  });
  return renewalPageSchema.parse(await readRpc(request, signal));
}

// ------------------------------------------------------------------ My Performance
const performanceSchema = z.object({
  period: z.object({ from: z.string(), to: z.string() }),
  person: z.object({ id: z.uuid(), name: nullableString }),
  is_lead: z.boolean(),
  kpis: z.object({
    open_now: count,
    taken: count,
    quotes_added: count,
    quotes_shared: count,
    policies_issued: count,
    premium_issued: z.coerce.number(),
    own_policies_checked: count,
    dealer_insured_percent: money,
    addon_take_up_percent: money,
    avg_days_booking_to_policy: money,
    renewals_won: count,
    renewals_lost: count,
  }),
  daily: z.array(z.object({ day: z.string(), quotes: count, issued: count, renewed: count })),
  insurers: z.array(z.object({ insurer: z.string(), policies: count, premium: z.coerce.number() })),
  people: z
    .array(
      z.object({
        user_id: z.uuid(),
        name: nullableString,
        open_now: count,
        quotes_shared: count,
        policies_issued: count,
        own_policies_checked: count,
        renewals_won: count,
      }),
    )
    .nullable(),
});
export type InsurancePerformance = z.infer<typeof performanceSchema>;

export async function fetchInsurancePerformance(
  input: { from?: string; to?: string; userId?: string },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_insurance_performance', {
    target_from_date: input.from || null,
    target_to_date: input.to || null,
    target_user_id: input.userId || null,
  });
  return performanceSchema.parse(await readRpc(request, signal));
}

// ------------------------------------------------------------------ Sales side
const bookingInsuranceSchema = z.array(
  z.object({
    id: z.uuid(),
    branch_id: z.uuid(),
    case_number: z.string(),
    booking_id: z.uuid(),
    booking_number: z.string(),
    status: z.enum(caseStatuses),
    insured: z.boolean(),
    own_policy: z.boolean(),
    assigned_user_name: nullableString,
    insurer: nullableString,
    premium: money,
    quotes: count,
    policy_number: nullableString,
    od_end: nullableString,
    tp_end: nullableString,
    loan_bank_pending: z.boolean(),
    close_reason: nullableString,
    updated_at: z.string(),
    can_upload: z.boolean(),
    documents: z.array(
      z.object({
        id: z.uuid(),
        document_type: z.string(),
        doc_group: z.enum(docGroups),
        required: z.boolean(),
        status: z.enum(documentStatuses),
        version,
        reject_reason: nullableString,
      }),
    ),
  }),
);
export type BookingInsurance = z.infer<typeof bookingInsuranceSchema>[number];

export async function fetchBookingInsurance(
  input: { bookingId?: string; customerId?: string },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_booking_insurance', {
    target_booking_id: input.bookingId ?? null,
    target_customer_id: input.customerId ?? null,
  });
  return bookingInsuranceSchema.parse((await readRpc(request, signal)) ?? []);
}

// ------------------------------------------------------------------ writes
async function call<T>(name: string, args: Record<string, unknown>, schema: z.ZodType<T>) {
  const { data, error } = await createClient().rpc(name, args);
  if (error) throw error;
  return schema.parse(data);
}
const caseResult = z
  .object({ id: z.uuid(), status: z.string(), version: z.coerce.number() })
  .passthrough();

export type CaseWorkAction =
  'TAKE' | 'RELEASE' | 'ASSIGN' | 'NOTE' | 'FOLLOWUP' | 'PRIORITY' | 'REOPEN';

export function updateInsuranceCaseWork(input: {
  caseId: string;
  version: number;
  action: CaseWorkAction;
  note?: string | null;
  assignee?: string | null;
  followupAt?: string | null;
  priority?: string | null;
}) {
  return call(
    'update_insurance_case_work',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_action: input.action,
      target_note: input.note ?? null,
      target_assignee: input.assignee ?? null,
      target_followup_at: input.followupAt ?? null,
      target_priority: input.priority ?? null,
    },
    caseResult,
  );
}

export function assignInsuranceCases(input: {
  caseIds: string[];
  assignee: string;
  note?: string;
}) {
  return call(
    'assign_insurance_cases',
    {
      target_case_ids: input.caseIds,
      target_assignee: input.assignee,
      target_note: input.note ?? null,
    },
    z.object({ assigned: count, skipped: count }),
  );
}

export type CaseDetailsPatch = Partial<{
  buyer_type: InsuranceBuyerType;
  kyc_reference: string | null;
  ncb_source: NcbSource;
  ncb_percent: number | null;
  previous_insurer: string | null;
  previous_policy_number: string | null;
  chassis_number: string | null;
  engine_number: string | null;
}>;

export function updateInsuranceCaseDetails(input: {
  caseId: string;
  version: number;
  details: CaseDetailsPatch;
}) {
  return call(
    'update_insurance_case_details',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_details: input.details,
    },
    caseResult,
  );
}

export type QuoteInput = {
  insurer_id: string;
  quote_reference?: string | null;
  idv?: number | null;
  od_premium: number;
  tp_premium: number;
  pa_premium: number;
  addons: { code: string; premium: number }[];
  ncb_percent?: number | null;
  discount_amount?: number | null;
  gst_amount: number;
  valid_until?: string | null;
};

/** Sum the desk and the customer both see: OD + TP + PA + add-ons − discount + GST. */
export function quoteTotal(quote: Omit<QuoteInput, 'insurer_id'>) {
  const addons = quote.addons.reduce((sum, item) => sum + (item.premium || 0), 0);
  return (
    (quote.od_premium || 0) +
    (quote.tp_premium || 0) +
    (quote.pa_premium || 0) +
    addons +
    (quote.gst_amount || 0) -
    (quote.discount_amount || 0)
  );
}

export function saveInsuranceQuote(input: {
  caseId: string;
  quoteId?: string | null;
  version?: number | null;
  action: 'SAVE' | 'WITHDRAW';
  quote?: QuoteInput;
}) {
  return call(
    'save_insurance_quote',
    {
      target_case_id: input.caseId,
      target_quote_id: input.quoteId ?? null,
      expected_version: input.version ?? null,
      target_action: input.action,
      target_quote: input.quote ?? null,
    },
    caseResult,
  );
}

export function chooseInsuranceQuote(input: {
  caseId: string;
  version: number;
  quoteId: string;
  covers?: string[] | null;
}) {
  return call(
    'choose_insurance_quote',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_quote_id: input.quoteId,
      target_covers: input.covers ?? null,
    },
    caseResult,
  );
}

export function updateInsuranceCovers(input: {
  caseId: string;
  version: number;
  covers: string[];
  optionFormAt: string | null;
  optionFormFileId?: string | null;
  cisGivenAt: string | null;
}) {
  return call(
    'update_insurance_covers',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_covers: input.covers,
      target_option_form_at: input.optionFormAt,
      target_option_form_file_id: input.optionFormFileId ?? null,
      target_cis_given_at: input.cisGivenAt,
    },
    caseResult,
  );
}

export type DocumentAction =
  'ATTACH' | 'SEEN_OFFLINE' | 'VERIFY' | 'REJECT' | 'RESET' | 'WAIVE' | 'REQUIRE';

export function setInsuranceDocument(input: {
  documentId: string;
  version: number;
  action: DocumentAction;
  fileId?: string | null;
  reason?: string | null;
}) {
  return call(
    'set_insurance_document',
    {
      target_document_id: input.documentId,
      expected_version: input.version,
      target_action: input.action,
      target_object_file_id: input.fileId ?? null,
      target_reason: input.reason ?? null,
    },
    z.object({ id: z.uuid(), status: z.string(), version: z.coerce.number() }),
  );
}

export function addInsuranceDocument(input: { caseId: string; name: string; required: boolean }) {
  return call(
    'add_insurance_document',
    { target_case_id: input.caseId, target_name: input.name, target_required: input.required },
    z.object({ id: z.uuid() }),
  );
}

export type ProposalInput = {
  proposal_number?: string | null;
  cover_note_number?: string | null;
  premium_paid_amount: number;
  premium_payment_mode: PaymentMode;
  premium_payment_reference?: string | null;
  premium_paid_at?: string | null;
  chassis_number?: string | null;
  engine_number?: string | null;
};

export function submitInsuranceProposal(input: {
  caseId: string;
  version: number;
  proposal: ProposalInput;
}) {
  return call(
    'submit_insurance_proposal',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_proposal: input.proposal,
    },
    caseResult,
  );
}

export type PolicyInput = {
  policy_number: string;
  policy_start: string;
  od_end?: string | null;
  tp_end?: string | null;
  idv?: number | null;
  od_premium?: number | null;
  tp_premium?: number | null;
  pa_premium?: number | null;
  addon_premium?: number | null;
  gst_amount?: number | null;
  total_premium?: number | null;
  policy_file_id?: string | null;
  hypothecation_on_policy?: boolean;
  hypothecation_bank?: string | null;
};

export function issueInsurancePolicy(input: {
  caseId: string;
  version: number;
  policy: PolicyInput;
}) {
  return call(
    'issue_insurance_policy',
    { target_case_id: input.caseId, expected_version: input.version, target_policy: input.policy },
    caseResult,
  );
}

export type OwnPolicyInput = Partial<{
  note: string;
  insurer: string;
  policy_number: string;
  policy_start: string;
  od_end: string;
  tp_end: string;
  idv: number;
  total_premium: number;
  covers: string[];
  chassis_number: string;
  engine_number: string;
  hypothecation_on_policy: boolean;
  hypothecation_bank: string;
  policy_file_id: string;
}>;

export function setInsuranceOwnPolicy(input: {
  caseId: string;
  version: number;
  action: 'START' | 'SAVE' | 'VERIFY' | 'UNDO';
  policy?: OwnPolicyInput;
}) {
  return call(
    'set_insurance_own_policy',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_action: input.action,
      target_policy: input.policy ?? null,
    },
    caseResult,
  );
}

export function saveInsuranceEndorsement(input: {
  caseId: string;
  endorsementId?: string | null;
  version?: number | null;
  action: 'REQUEST' | 'DONE' | 'CANCEL';
  type?: EndorsementType | null;
  details?: string | null;
  number?: string | null;
  fileId?: string | null;
}) {
  return call(
    'save_insurance_endorsement',
    {
      target_case_id: input.caseId,
      target_endorsement_id: input.endorsementId ?? null,
      expected_version: input.version ?? null,
      target_action: input.action,
      target_type: input.type ?? null,
      target_details: input.details ?? null,
      target_number: input.number ?? null,
      target_file_id: input.fileId ?? null,
    },
    caseResult,
  );
}

export function recordInsurancePayout(input: {
  caseId: string;
  percent: number | null;
  expected: number | null;
  received: number | null;
  receivedAt: string | null;
  reference: string | null;
}) {
  return call(
    'record_insurance_payout',
    {
      target_case_id: input.caseId,
      target_percent: input.percent,
      target_expected: input.expected,
      target_received: input.received,
      target_received_at: input.receivedAt,
      target_reference: input.reference,
    },
    z.object({ id: z.uuid() }),
  );
}

export function closeInsuranceCase(input: { caseId: string; version: number; reason: string }) {
  return call(
    'close_insurance_case',
    { target_case_id: input.caseId, expected_version: input.version, target_reason: input.reason },
    caseResult,
  );
}

export type CustomerMessageKind = 'QUOTES' | 'DOCUMENTS' | 'POLICY';
export type CustomerMessageChannel = 'WHATSAPP' | 'SMS' | 'EMAIL' | 'CALL' | 'OTHER';

export function logInsuranceCustomerMessage(input: {
  caseId: string;
  kind: CustomerMessageKind;
  channel: CustomerMessageChannel;
  mode: 'MANUAL' | 'PREVIEW';
  note?: string | null;
}) {
  return call(
    'log_insurance_customer_message',
    {
      target_case_id: input.caseId,
      target_kind: input.kind,
      target_channel: input.channel,
      target_mode: input.mode,
      target_note: input.note ?? null,
    },
    z.object({ message: z.string(), logged: z.boolean().optional() }).passthrough(),
  );
}

export type RenewalAction = 'CONTACT' | 'QUOTE' | 'RENEWED' | 'LOST' | 'FOLLOWUP' | 'REOPEN';
export type RenewalDetails = Partial<{
  note: string;
  quoted_insurer: string;
  quoted_premium: number;
  renewed_insurer: string;
  renewed_policy_number: string;
  renewed_premium: number;
  renewed_od_end: string;
  followup_at: string | null;
}>;

export function updateInsuranceRenewal(input: {
  renewalId: string;
  version: number;
  action: RenewalAction;
  details?: RenewalDetails;
}) {
  return call(
    'update_insurance_renewal',
    {
      target_renewal_id: input.renewalId,
      expected_version: input.version,
      target_action: input.action,
      target_details: input.details ?? null,
    },
    z.object({ id: z.uuid(), status: z.string(), version: z.coerce.number() }),
  );
}

export type InsurerInput = {
  name: string;
  insurer_type: InsurerType;
  branch_ids: string[];
  addons_offered: string[];
  contact_name?: string | null;
  contact_phone?: string | null;
  contact_email?: string | null;
  notes?: string | null;
  active?: boolean;
  payout_percent?: number | null;
};

export function saveInsuranceInsurer(input: {
  insurerId?: string | null;
  version?: number | null;
  insurer: InsurerInput;
}) {
  return call(
    'save_insurance_insurer',
    {
      target_insurer_id: input.insurerId ?? null,
      expected_version: input.version ?? null,
      target_insurer: input.insurer,
    },
    z.object({ id: z.uuid(), version: z.coerce.number() }),
  );
}

export function saveInsuranceDocumentType(input: {
  typeId?: string | null;
  version?: number | null;
  docGroup: InsuranceDocGroup;
  name: string;
  required: boolean;
  sortOrder: number;
  active: boolean;
}) {
  return call(
    'save_insurance_document_type',
    {
      target_type_id: input.typeId ?? null,
      expected_version: input.version ?? null,
      target_doc_group: input.docGroup,
      target_name: input.name,
      target_required: input.required,
      target_sort_order: input.sortOrder,
      target_active: input.active,
    },
    z.object({ id: z.uuid() }),
  );
}

export function saveInsuranceCoverOption(input: {
  optionId?: string | null;
  version?: number | null;
  option: Partial<{
    code: string;
    name: string;
    description: string | null;
    sort_order: number;
    mandatory: boolean;
    active: boolean;
  }>;
}) {
  return call(
    'save_insurance_cover_option',
    {
      target_option_id: input.optionId ?? null,
      expected_version: input.version ?? null,
      target_option: input.option,
    },
    z.object({ id: z.uuid() }),
  );
}

export function saveInsuranceSettings(input: {
  version: number;
  settings: Partial<{ tp_term_years: number; od_term_years: number; renewal_window_days: number }>;
}) {
  return call(
    'save_insurance_settings',
    { expected_version: input.version, target_settings: input.settings },
    z.object({ version: z.coerce.number() }),
  );
}

// ------------------------------------------------------------------ errors and formatting
const insuranceErrors: Record<string, string> = {
  INSURANCE_PERMISSION_REQUIRED: 'Your role cannot use the Insurance desk.',
  INSURANCE_CASE_NOT_FOUND: 'This case is gone or outside your branches.',
  INSURANCE_CASE_VERSION_CONFLICT: 'Someone changed this case a moment ago. It has been refreshed.',
  INSURANCE_CASE_NOT_YOURS: 'Take the case first, or ask the Insurance Manager to give it to you.',
  INSURANCE_CASE_ALREADY_TAKEN: 'Someone else took this case a moment ago.',
  INSURANCE_LEAD_REQUIRED: 'Only the Insurance Manager can do this.',
  INSURANCE_CASE_CLOSED: 'The case is closed. The Insurance Manager can reopen it.',
  INSURANCE_CASE_NOT_CLOSED: 'Only a cancelled case can be reopened.',
  INSURANCE_ALREADY_INSURED: 'The car is already insured; quotes and covers are locked.',
  INSURANCE_ASSIGNEE_INVALID: 'That person does not work Insurance in this branch.',
  INSURANCE_REASON_REQUIRED: 'Give a reason (at least a few words).',
  INSURANCE_NOTE_REQUIRED: 'Write the note first.',
  INVALID_INSURANCE_FOLLOWUP: 'Pick a follow-up within the next 180 days.',
  INVALID_INSURANCE_ACTION: 'That action is not allowed here.',
  INVALID_INSURANCE_DETAILS: 'Check the details: NCB is 0–65% and numbers must be short.',
  INSURANCE_OWN_POLICY_CASE:
    'The customer brings their own policy; switch back to get dealer quotes.',
  INSURANCE_INSURER_INVALID: 'Pick an active insurer from the list.',
  INVALID_INSURANCE_QUOTE:
    'Check the quote: premiums cannot be negative and the total must be above zero.',
  INSURANCE_QUOTE_NOT_FOUND: 'That quote is gone. Refresh the case.',
  INSURANCE_QUOTE_VERSION_CONFLICT: 'This quote was changed a moment ago. It has been refreshed.',
  INSURANCE_QUOTE_LOCKED: 'A chosen or withdrawn quote cannot be edited.',
  INSURANCE_QUOTE_EXPIRED: 'This quote has expired. Get a fresh one from the insurer.',
  INSURANCE_PROPOSAL_ALREADY_SUBMITTED:
    'The proposal is with the insurer; the quote can no longer change.',
  INSURANCE_COVER_INVALID: 'One of the covers is not in the list.',
  INSURANCE_MANDATORY_COVER_MISSING: 'Third-party liability (Section I) is required by law.',
  INVALID_INSURANCE_DATE: 'Dates cannot be in the future.',
  INSURANCE_FILE_INVALID: 'Upload the file to this case first.',
  INSURANCE_DOCUMENT_UPLOAD_DENIED: 'You cannot add files to this case.',
  INSURANCE_DOCUMENT_NOT_FOUND: 'That document is gone. Refresh the case.',
  INSURANCE_DOCUMENT_VERSION_CONFLICT:
    'This document was changed a moment ago. It has been refreshed.',
  INSURANCE_DOCUMENT_NOT_RECEIVED: 'Only a received file can be verified.',
  INSURANCE_DOCUMENT_EXISTS: 'That document is already on the checklist.',
  INVALID_INSURANCE_DOCUMENT: 'Give the document a name (2–120 characters).',
  INSURANCE_QUOTE_NOT_CHOSEN: 'The customer has to accept a quote first.',
  INSURANCE_CAR_NOT_ALLOCATED:
    'No chassis and engine number yet: Inventory has to allocate the car, or enter them.',
  INSURANCE_OPTION_FORM_REQUIRED: 'Record the signed Customer Option Form first (Covers tab).',
  INSURANCE_DOCUMENTS_PENDING: 'Some required documents are missing or rejected.',
  INSURANCE_PAYMENT_REQUIRED: 'Enter the premium paid and how it was paid.',
  INVALID_INSURANCE_PROPOSAL: 'Check the proposal figures and dates.',
  INSURANCE_PROPOSAL_REQUIRED: 'Send the proposal first.',
  INSURANCE_POLICY_DETAILS_REQUIRED:
    'Enter the insurer, policy number and start, OD and TP end dates.',
  INSURANCE_POLICY_FILE_REQUIRED: 'Upload the policy copy.',
  INVALID_INSURANCE_POLICY: 'Check the policy figures and dates.',
  INSURANCE_DEALER_POLICY_IN_PROGRESS: 'A dealer policy is already in progress for this car.',
  INSURANCE_NOT_OWN_POLICY: 'This case is not marked as the customer’s own policy.',
  INSURANCE_CHASSIS_MISMATCH: 'The chassis number on the policy does not match the allocated car.',
  INSURANCE_POLICY_EXPIRED: 'That policy has already ended.',
  INSURANCE_NOT_INSURED: 'The car is not insured yet.',
  INSURANCE_NOT_ISSUED: 'Payout can be recorded only on an issued dealer policy.',
  INVALID_INSURANCE_ENDORSEMENT: 'Pick the endorsement type.',
  INSURANCE_ENDORSEMENT_NOT_FOUND: 'That endorsement is gone. Refresh the case.',
  INSURANCE_ENDORSEMENT_VERSION_CONFLICT: 'This endorsement was changed a moment ago.',
  INSURANCE_ENDORSEMENT_CLOSED: 'That endorsement is already done or cancelled.',
  INVALID_INSURANCE_PAYOUT: 'Payout % must be 0–50, and a received amount needs its date.',
  INVALID_INSURANCE_MESSAGE: 'Pick how it was sent.',
  INSURANCE_NO_QUOTES: 'Add at least one quote first.',
  INVALID_INSURANCE_RENEWAL: 'Enter the insurer, policy number and premium.',
  INSURANCE_RENEWAL_NOT_FOUND: 'That renewal is gone. Refresh the list.',
  INSURANCE_RENEWAL_VERSION_CONFLICT:
    'This renewal was changed a moment ago. It has been refreshed.',
  INSURANCE_RENEWAL_CLOSED: 'This renewal is already decided.',
  INSURANCE_RENEWAL_NOT_CLOSED: 'Only the Insurance Manager can reopen a decided renewal.',
  INVALID_INSURANCE_INSURER: 'Give the insurer a name (2–120 characters) and a payout of 0–50%.',
  INSURANCE_INSURER_EXISTS: 'An insurer with this name already exists.',
  INSURANCE_INSURER_NOT_FOUND: 'That insurer is gone. Refresh the list.',
  INSURANCE_INSURER_VERSION_CONFLICT:
    'This insurer was changed a moment ago. It has been refreshed.',
  INSURANCE_DOCUMENT_TYPE_VERSION_CONFLICT:
    'This checklist item was changed a moment ago. It has been refreshed.',
  INSURANCE_COVER_EXISTS: 'An add-on with this name already exists.',
  INSURANCE_COVER_VERSION_CONFLICT: 'This cover was changed a moment ago. It has been refreshed.',
  INVALID_INSURANCE_COVER: 'Give the add-on a name.',
  INSURANCE_SETTINGS_VERSION_CONFLICT:
    'The settings were changed a moment ago. They have been refreshed.',
  INVALID_INSURANCE_SETTINGS: 'Terms are 1–5 years and the renewal window 15–120 days.',
  INVALID_INSURANCE_QUERY: 'That filter is not valid.',
  INVALID_INSURANCE_PERIOD: 'Pick a period of up to 400 days.',
  BRANCH_ACCESS_REQUIRED: 'That branch is outside your access.',
  DOCUMENT_UPLOAD_PRESIGN_FAILED:
    'The file could not be uploaded. Check its type (PDF or image) and size.',
  DOCUMENT_UPLOAD_TRANSFER_FAILED: 'The upload was interrupted. Try again.',
  DOCUMENT_UPLOAD_FINALIZE_FAILED: 'The upload could not be confirmed. Try again.',
};

export function insuranceErrorText(error: unknown) {
  const message = (error as { message?: string } | null)?.message ?? '';
  return insuranceErrors[message] ?? 'That did not work. Refresh and try again.';
}

export function isInsuranceConflict(error: unknown) {
  const message = (error as { message?: string } | null)?.message ?? '';
  return message.endsWith('VERSION_CONFLICT') || message === 'INSURANCE_CASE_ALREADY_TAKEN';
}

export function rupees(value: number | null | undefined) {
  if (value === null || value === undefined) return '—';
  return `₹${Math.round(value).toLocaleString('en-IN')}`;
}
