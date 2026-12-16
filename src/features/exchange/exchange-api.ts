import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { readRpc } from '@/lib/supabase/read-rpc';

// The Exchange desk (owner plan 2026-12-16, docs/exchange/README.md): reads and writes go through
// the exchange RPCs only. Sales asks for a valuation from the lead or the booking; the desk
// inspects, prices (above the Manager's limit it needs approval), offers, takes the old car in
// (the agreed price less any loan payoff is credited to the booking) and follows the RC transfer
// until the car is in the dealer's name.

const count = z.coerce.number().int().nonnegative();
const money = z.coerce.number().nullable();
const nullableString = z.string().nullable();
const id = z.string().min(1);
const version = z.coerce.number().int().positive();

export const caseStatuses = [
  'DRAFT',
  'REQUESTED',
  'INSPECTION_SCHEDULED',
  'EVALUATED',
  'OFFERED',
  'ACCEPTED',
  'PICKED_UP',
  'COMPLETED',
  'REJECTED',
  'CANCELLED',
] as const;
export type ExchangeCaseStatus = (typeof caseStatuses)[number];
export const caseStatusLabels: Record<ExchangeCaseStatus, string> = {
  DRAFT: 'Draft',
  REQUESTED: 'Requested',
  INSPECTION_SCHEDULED: 'Inspection',
  EVALUATED: 'Priced',
  OFFERED: 'Offered',
  ACCEPTED: 'Accepted',
  PICKED_UP: 'Taken in',
  COMPLETED: 'Completed',
  REJECTED: 'Declined',
  CANCELLED: 'Cancelled',
};
export const caseStatusVariant: Record<
  ExchangeCaseStatus,
  'warning' | 'info' | 'success' | 'secondary' | 'teal' | 'indigo' | 'violet' | 'orange' | 'cyan'
> = {
  DRAFT: 'secondary',
  REQUESTED: 'warning',
  INSPECTION_SCHEDULED: 'cyan',
  EVALUATED: 'indigo',
  OFFERED: 'violet',
  ACCEPTED: 'teal',
  PICKED_UP: 'orange',
  COMPLETED: 'success',
  REJECTED: 'secondary',
  CANCELLED: 'secondary',
};
export const openStatuses: readonly ExchangeCaseStatus[] = [
  'REQUESTED',
  'INSPECTION_SCHEDULED',
  'EVALUATED',
  'OFFERED',
  'ACCEPTED',
  'PICKED_UP',
];
export const isOpenStatus = (status: ExchangeCaseStatus) => openStatuses.includes(status);

export const caseViews = [
  'MINE',
  'UNASSIGNED',
  'ATTENTION',
  'TO_INSPECT',
  'TO_PRICE',
  'APPROVAL',
  'OFFERED',
  'ACCEPTED',
  'PICKED_UP',
  'COMPLETED',
  'CLOSED',
  'ALL',
] as const;
export type ExchangeCaseView = (typeof caseViews)[number] | 'OPEN';
export const caseViewLabels: Record<(typeof caseViews)[number], string> = {
  MINE: 'My cases',
  UNASSIGNED: 'Not taken',
  ATTENTION: 'Needs action',
  TO_INSPECT: 'To inspect',
  TO_PRICE: 'To price',
  APPROVAL: 'Approval',
  OFFERED: 'Offered',
  ACCEPTED: 'Accepted',
  PICKED_UP: 'Taken in',
  COMPLETED: 'Completed',
  CLOSED: 'Closed',
  ALL: 'All',
};

export const caseSorts = [
  'action:asc',
  'inspection:asc',
  'updated:desc',
  'created:desc',
  'value:desc',
  'picked:desc',
] as const;
export type ExchangeCaseSort = (typeof caseSorts)[number];
export const caseSortLabels: Record<ExchangeCaseSort, string> = {
  'action:asc': 'Needs action first',
  'inspection:asc': 'Inspection, soonest',
  'updated:desc': 'Recently updated',
  'created:desc': 'Newest requests',
  'value:desc': 'Highest value',
  'picked:desc': 'Recently taken in',
};

export const inspectionPlaces = ['SHOWROOM', 'CUSTOMER_LOCATION', 'OTHER'] as const;
export type InspectionPlace = (typeof inspectionPlaces)[number];
export const inspectionPlaceLabels: Record<InspectionPlace, string> = {
  SHOWROOM: 'At the showroom',
  CUSTOMER_LOCATION: "At the customer's place",
  OTHER: 'Somewhere else',
};

export const pointGrades = ['GOOD', 'AVERAGE', 'POOR', 'NA'] as const;
export type PointGrade = (typeof pointGrades)[number];
export const pointGradeLabels: Record<PointGrade, string> = {
  GOOD: 'Good',
  AVERAGE: 'Average',
  POOR: 'Poor',
  NA: 'N/A',
};
export const conditionGrades = ['EXCELLENT', 'GOOD', 'AVERAGE', 'POOR'] as const;
export type ConditionGrade = (typeof conditionGrades)[number];
export const conditionGradeLabels: Record<ConditionGrade, string> = {
  EXCELLENT: 'Excellent',
  GOOD: 'Good',
  AVERAGE: 'Average',
  POOR: 'Poor',
};
export const inspectionCategoryLabels: Record<string, string> = {
  EXTERIOR: 'Exterior',
  INTERIOR: 'Interior',
  ENGINE: 'Engine & gearbox',
  UNDERBODY: 'Underbody',
  TYRES: 'Tyres & brakes',
  ELECTRICAL: 'Electrical',
  HISTORY: 'History',
};
export const insuranceTypes = ['COMPREHENSIVE', 'ZERO_DEP', 'THIRD_PARTY', 'EXPIRED'] as const;
export type InsuranceType = (typeof insuranceTypes)[number];
export const insuranceTypeLabels: Record<InsuranceType, string> = {
  COMPREHENSIVE: 'Comprehensive',
  ZERO_DEP: 'Zero depreciation',
  THIRD_PARTY: 'Third party only',
  EXPIRED: 'Expired',
};
export const transmissions = ['MANUAL', 'AUTOMATIC', 'AMT', 'CVT', 'DCT', 'EV'] as const;
export const informChannels = ['CALL', 'WHATSAPP', 'SMS', 'EMAIL', 'IN_PERSON', 'OTHER'] as const;
export type InformChannel = (typeof informChannels)[number];
export const informChannelLabels: Record<InformChannel, string> = {
  CALL: 'Phone call',
  WHATSAPP: 'WhatsApp (from my phone)',
  SMS: 'SMS',
  EMAIL: 'Email',
  IN_PERSON: 'In person',
  OTHER: 'Other',
};
export const offerApprovalLabels: Record<string, string> = {
  NOT_NEEDED: 'Within the limit',
  PENDING: 'Waiting for the Manager',
  APPROVED: 'Approved',
  RETURNED: 'Sent back',
};

const branchSchema = z.object({ id, name: z.string() });
export type ExchangeBranch = z.infer<typeof branchSchema>;

// ------------------------------------------------------------------ case list
const caseRowSchema = z.object({
  id,
  status: z.enum(caseStatuses),
  stage: z.string(),
  version,
  priority: z.string(),
  case_number: z.string(),
  branch_id: id,
  branch_name: nullableString,
  booking_id: id.nullable(),
  booking_number: nullableString,
  booking_status: nullableString,
  lead_id: id.nullable(),
  customer_id: id,
  customer_name: z.string(),
  customer_phone: nullableString,
  vehicle: nullableString,
  registration: nullableString,
  odometer_km: z.coerce.number().nullable(),
  on_loan: z.boolean().nullable(),
  loan_outstanding: money,
  expected_value: money,
  proposed_value: money,
  offered_value: money,
  agreed_value: money,
  offer_approval: z.string(),
  offer_valid_until: nullableString,
  inspection_at: nullableString,
  inspection_place: nullableString,
  inspected_at: nullableString,
  picked_up_at: nullableString,
  credit_amount: money,
  loan_payoff_amount: money,
  papers_missing_pickup: count,
  papers_missing_transfer: count,
  rc_transfer_submitted_on: nullableString,
  rc_transferred_on: nullableString,
  completed_at: nullableString,
  requested_by_name: nullableString,
  assigned_user_id: id.nullable(),
  assigned_user_name: nullableString,
  next_followup_at: nullableString,
  attention: nullableString,
  close_reason: nullableString,
  created_at: z.string(),
  updated_at: z.string(),
  last_activity_at: nullableString,
});
export type ExchangeCaseRow = z.infer<typeof caseRowSchema>;

const casePageSchema = z.object({
  total: count,
  view_counts: z.record(z.string(), count),
  kpis: z.object({
    open: count,
    to_inspect_today: count,
    awaiting_approval: count,
    offers_out: count,
    to_pick_up: count,
    rc_pending: count,
    completed_month: count,
  }),
  is_lead: z.boolean(),
  viewer_id: id,
  branches: z.array(branchSchema),
  rows: z.array(caseRowSchema),
});
export type ExchangeCasePage = z.infer<typeof casePageSchema>;

export type ExchangeCaseQuery = {
  view: ExchangeCaseView;
  branchId: string;
  assignee: string;
  brand: string;
  search: string;
  from: string;
  to: string;
  sort: ExchangeCaseSort;
  page: number;
  pageSize: 25 | 50 | 100;
};

export async function fetchExchangeCases(query: ExchangeCaseQuery, signal?: AbortSignal) {
  const request = createClient().rpc('get_exchange_case_page', {
    target_view: query.view,
    target_branch_id: query.branchId || null,
    target_assignee: query.assignee || null,
    target_brand: query.brand.trim() || null,
    target_search: query.search.trim() || null,
    target_from_date: query.from || null,
    target_to_date: query.to || null,
    target_sort: query.sort,
    page_number: query.page,
    page_size: query.pageSize,
    target_timezone: browserTimezone(),
  });
  return casePageSchema.parse(await readRpc(request, signal));
}

// ------------------------------------------------------------------ case detail
const inspectionItemSchema = z.object({
  id,
  code: z.string(),
  category: z.string(),
  label: z.string(),
  grade: z.enum(pointGrades).nullable(),
  note: nullableString,
});
export type ExchangeInspectionItem = z.infer<typeof inspectionItemSchema>;

const paperSchema = z.object({
  id,
  code: z.string(),
  label: z.string(),
  needed_for: z.enum(['PICKUP', 'TRANSFER']),
  optional: z.boolean(),
  loan_only: z.boolean(),
  needed: z.boolean(),
  received: z.boolean(),
  not_applicable: z.boolean(),
  file_id: id.nullable(),
  file_name: nullableString,
  received_at: nullableString,
  received_by_name: nullableString,
  version: z.coerce.number().int(),
});
export type ExchangePaper = z.infer<typeof paperSchema>;

const fileSchema = z.object({ id, name: nullableString, mime_type: nullableString });
export type ExchangeFile = z.infer<typeof fileSchema>;

const eventSchema = z.object({
  id,
  event: z.string(),
  from_status: nullableString,
  to_status: nullableString,
  note: nullableString,
  metadata: z.record(z.string(), z.unknown()).nullable(),
  created_at: z.string(),
  actor_name: nullableString,
});
export type ExchangeEvent = z.infer<typeof eventSchema>;

const caseDetailSchema = z.object({
  id,
  organization_id: id,
  branch_id: id,
  branch_name: nullableString,
  case_number: z.string(),
  status: z.enum(caseStatuses),
  stage: z.string(),
  version,
  priority: z.string(),
  notes: nullableString,
  attention: nullableString,
  claimed_at: nullableString,
  closed_at: nullableString,
  close_reason: nullableString,
  next_followup_at: nullableString,
  followup_note: nullableString,
  requested_by: id.nullable(),
  requested_by_name: nullableString,
  assigned_user_id: id.nullable(),
  assigned_user_name: nullableString,
  created_at: z.string(),
  updated_at: z.string(),
  customer: z.object({
    id,
    name: z.string(),
    phone: nullableString,
    email: nullableString,
  }),
  lead: z.object({ id, stage: nullableString, consultant_name: nullableString }).nullable(),
  booking: z
    .object({
      id,
      booking_number: z.string(),
      status: z.string(),
      vehicle: nullableString,
      total_value: money,
      expected_delivery_date: nullableString,
      consultant_name: nullableString,
      delivery_status: nullableString,
      payment: z
        .object({
          payable: money,
          paid: money,
          balance: money,
          status: nullableString,
        })
        .passthrough()
        .nullable(),
    })
    .nullable(),
  vehicle: z
    .object({
      id,
      label: nullableString,
      registration: nullableString,
      brand: nullableString,
      model: nullableString,
      variant: nullableString,
      model_year: z.coerce.number().nullable(),
      fuel_type: nullableString,
      transmission: nullableString,
      colour: nullableString,
      odometer_km: z.coerce.number().nullable(),
      ownership: nullableString,
      owners_count: z.coerce.number().nullable(),
    })
    .nullable(),
  inspection: z.object({
    at: nullableString,
    place: nullableString,
    address: nullableString,
    inspected_at: nullableString,
    inspected_by_name: nullableString,
    condition_grade: z.enum(conditionGrades).nullable(),
    note: nullableString,
    items: z.array(inspectionItemSchema),
    photos: z.array(fileSchema),
  }),
  checks: z.object({
    rc_verified: z.boolean().nullable(),
    insurance_type: z.enum(insuranceTypes).nullable(),
    insurance_valid_until: nullableString,
    insurance_claims: z.boolean().nullable(),
    hypothecated: z.boolean().nullable(),
    loan_bank: nullableString,
    loan_outstanding: money,
    challan_amount: money,
  }),
  price: z.object({
    expected_value: money,
    market_value: money.optional(),
    refurbishment_estimate: money.optional(),
    proposed_value: money,
    proposed_at: nullableString,
    proposed_by_name: nullableString,
    offer_approval: z.string(),
    approval_requested_at: nullableString,
    approved_at: nullableString,
    approved_by_name: nullableString,
    approval_note: nullableString,
    offered_value: money,
    offered_at: nullableString,
    offer_valid_until: nullableString,
    offer_count: count,
    customer_informed_at: nullableString,
    informed_channel: nullableString,
    agreed_value: money,
    decided_at: nullableString,
    decided_by_name: nullableString,
    rejection_reason: nullableString,
  }),
  pickup: z.object({
    papers: z.array(paperSchema),
    papers_missing_pickup: z.array(z.string()),
    papers_missing_transfer: z.array(z.string()),
    picked_up_at: nullableString,
    picked_up_by_name: nullableString,
    odometer_km: z.coerce.number().nullable(),
    loan_payoff_amount: money,
    loan_payoff_bank: nullableString,
    loan_payoff_at: nullableString,
    credit_amount: money,
    shortfall_amount: money,
    credit_payment_id: id.nullable(),
  }),
  transfer: z.object({
    submitted_on: nullableString,
    office: nullableString,
    transferred_on: nullableString,
    new_rc_file_id: id.nullable(),
    new_rc_file_name: nullableString,
    sent_to_yard_at: nullableString,
    completed_at: nullableString,
  }),
  settings: z.object({ approval_limit: money, offer_valid_days: z.coerce.number() }),
  permissions: z.object({
    is_desk: z.boolean(),
    is_lead: z.boolean(),
    can_take: z.boolean(),
    can_work: z.boolean(),
    can_answer: z.boolean(),
    can_upload: z.boolean(),
    can_download: z.boolean(),
  }),
  events: z.array(eventSchema),
});
export type ExchangeCaseDetail = z.infer<typeof caseDetailSchema>;

export async function fetchExchangeCase(caseId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_exchange_case_detail', { target_case_id: caseId });
  return caseDetailSchema.parse(await readRpc(request, signal));
}

const assigneeSchema = z.object({
  id,
  name: z.string(),
  role: nullableString,
  open_cases: count,
  inspections_today: count,
});
export type ExchangeAssignee = z.infer<typeof assigneeSchema>;

export async function fetchExchangeAssignees(branchId: string | null, signal?: AbortSignal) {
  const request = createClient().rpc('get_exchange_assignees', {
    target_branch_id: branchId || null,
  });
  return z.array(assigneeSchema).parse((await readRpc(request, signal)) ?? []);
}

// ------------------------------------------------------------------ evaluations calendar
const evaluationsSchema = z.object({
  from: z.string(),
  days: count,
  is_lead: z.boolean(),
  booked: z.array(
    z.object({
      id,
      case_number: z.string(),
      version,
      status: z.enum(caseStatuses),
      customer_name: z.string(),
      customer_phone: nullableString,
      vehicle: nullableString,
      registration: nullableString,
      inspection_at: z.string(),
      place: nullableString,
      address: nullableString,
      inspected: z.boolean(),
      assigned_user_id: id.nullable(),
      assigned_user_name: nullableString,
      branch_name: nullableString,
    }),
  ),
  to_book: z.array(
    z.object({
      id,
      case_number: z.string(),
      version,
      customer_name: z.string(),
      customer_phone: nullableString,
      vehicle: nullableString,
      created_at: z.string(),
      assigned_user_id: id.nullable(),
      assigned_user_name: nullableString,
      booking_number: nullableString,
    }),
  ),
  done: z.array(
    z.object({
      id,
      case_number: z.string(),
      status: z.enum(caseStatuses),
      stage: z.string(),
      customer_name: z.string(),
      vehicle: nullableString,
      inspected_at: z.string(),
      condition_grade: nullableString,
      expected_value: money,
      proposed_value: money,
      offered_value: money,
      inspected_by_name: nullableString,
    }),
  ),
});
export type ExchangeEvaluations = z.infer<typeof evaluationsSchema>;

export async function fetchExchangeEvaluations(
  input: { branchId: string; assignee: string; from: string; days: number },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_exchange_evaluations', {
    target_branch_id: input.branchId || null,
    target_assignee: input.assignee || null,
    target_from_date: input.from || null,
    target_days: input.days,
    target_timezone: browserTimezone(),
  });
  return evaluationsSchema.parse(await readRpc(request, signal));
}

// ------------------------------------------------------------------ settings
const settingsSchema = z.object({
  version,
  approval_limit: money,
  offer_valid_days: z.coerce.number(),
  is_lead: z.boolean(),
  updated_at: nullableString,
  updated_by_name: nullableString,
  points: z.array(
    z.object({ code: z.string(), category: z.string(), label: z.string(), enabled: z.boolean() }),
  ),
});
export type ExchangeSettings = z.infer<typeof settingsSchema>;

export async function fetchExchangeSettings(signal?: AbortSignal) {
  return settingsSchema.parse(await readRpc(createClient().rpc('get_exchange_settings'), signal));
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
    needs_action: count,
    new_requests: count,
    inspections_today: count,
    to_price: count,
    awaiting_approval: count,
    offers_out: count,
    offers_expiring: count,
    to_pick_up: count,
    papers_pending: count,
    rc_pending: count,
    completed_month: count,
    conversion_pct: z.coerce.number().nullable(),
    avg_gap_pct: z.coerce.number().nullable(),
    avg_days_to_offer: z.coerce.number().nullable(),
    accepted_value: money,
  }),
  attention: z.array(
    z.object({
      id,
      case_number: z.string(),
      status: z.enum(caseStatuses),
      customer_name: z.string(),
      vehicle: nullableString,
      reason: z.string(),
      assigned_user_name: nullableString,
    }),
  ),
  inspections: z.array(
    z.object({
      id,
      case_number: z.string(),
      customer_name: z.string(),
      vehicle: nullableString,
      inspection_at: z.string(),
      assigned_user_name: nullableString,
    }),
  ),
  funnel: z.array(z.object({ stage: z.string(), value: count })),
  by_brand: z.array(z.object({ brand: z.string(), requests: count, accepted: count })),
  weekly: z.array(z.object({ week: z.string(), offers: count, accepted: count })),
  status_counts: z.record(z.string(), count),
  team: z
    .array(
      z.object({
        user_id: id,
        name: z.string(),
        open: count,
        needs_action: count,
        accepted: count,
      }),
    )
    .nullable()
    .optional(),
});
export type ExchangeDashboard = z.infer<typeof dashboardSchema>;

export async function fetchExchangeDashboard(
  input: { from: string; to: string; branchId: string },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_exchange_dashboard', {
    target_from_date: input.from || null,
    target_to_date: input.to || null,
    target_branch_id: input.branchId || null,
    target_timezone: browserTimezone(),
  });
  return dashboardSchema.parse(await readRpc(request, signal));
}

// ------------------------------------------------------------------ performance
const performanceSchema = z.object({
  period: z.object({ from: z.string(), to: z.string() }),
  person: z.object({ id, name: nullableString }),
  is_lead: z.boolean(),
  kpis: z.object({
    open_now: count,
    taken: count,
    inspections: count,
    offers: count,
    sent_for_approval: count,
    accepted: count,
    declined: count,
    picked_up: count,
    completed: count,
    accepted_value: money,
    avg_days_request_to_offer: z.coerce.number().nullable(),
    avg_days_pickup_to_transfer: z.coerce.number().nullable(),
  }),
  daily: z.array(
    z.object({ day: z.string(), inspections: count, offers: count, picked_up: count }),
  ),
  people: z
    .array(
      z.object({
        user_id: id,
        name: z.string(),
        open_now: count,
        inspections: count,
        offers: count,
        picked_up: count,
        completed: count,
      }),
    )
    .nullable(),
});
export type ExchangePerformance = z.infer<typeof performanceSchema>;

export async function fetchExchangePerformance(
  input: { from: string; to: string; userId?: string | null },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_exchange_performance', {
    target_from_date: input.from || null,
    target_to_date: input.to || null,
    target_user_id: input.userId || null,
    target_timezone: browserTimezone(),
  });
  return performanceSchema.parse(await readRpc(request, signal));
}

// ------------------------------------------------------------------ Sales side
export const salesViews = ['OPEN', 'OFFERED', 'ACCEPTED', 'DONE', 'CLOSED', 'ALL'] as const;
export type SalesExchangeView = (typeof salesViews)[number];
export const salesViewLabels: Record<SalesExchangeView, string> = {
  OPEN: 'Open',
  OFFERED: 'Offer to answer',
  ACCEPTED: 'Accepted',
  DONE: 'Taken in',
  CLOSED: 'Closed',
  ALL: 'All',
};

const salesRowSchema = z.object({
  id,
  case_number: z.string(),
  status: z.enum(caseStatuses),
  stage: z.string(),
  version,
  lead_id: id.nullable(),
  booking_id: id.nullable(),
  booking_number: nullableString,
  customer_id: id,
  customer_name: z.string(),
  customer_phone: nullableString,
  vehicle: nullableString,
  registration: nullableString,
  expected_value: money,
  offered_value: money,
  offer_valid_until: nullableString,
  agreed_value: money,
  credit_amount: money,
  inspection_at: nullableString,
  assigned_user_name: nullableString,
  close_reason: nullableString,
  created_at: z.string(),
  updated_at: z.string(),
});
export type SalesExchangeRow = z.infer<typeof salesRowSchema>;

const salesPageSchema = z.object({
  total: count,
  can_request: z.boolean(),
  view_counts: z.record(z.string(), count),
  rows: z.array(salesRowSchema),
});
export type SalesExchangePage = z.infer<typeof salesPageSchema>;

export async function fetchSalesExchangePage(
  input: { view: SalesExchangeView; search: string; page: number; pageSize: number },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_sales_exchange_page', {
    target_view: input.view,
    target_search: input.search.trim() || null,
    page_number: input.page,
    page_size: input.pageSize,
  });
  return salesPageSchema.parse(await readRpc(request, signal));
}

const bookingExchangeSchema = z.array(
  z.object({
    id,
    case_number: z.string(),
    status: z.enum(caseStatuses),
    stage: z.string(),
    version,
    booking_id: id.nullable(),
    lead_id: id.nullable(),
    booking_number: nullableString,
    vehicle: nullableString,
    registration: nullableString,
    expected_value: money,
    offered_value: money,
    offer_valid_until: nullableString,
    agreed_value: money,
    inspection_at: nullableString,
    picked_up_at: nullableString,
    credit_amount: money,
    loan_payoff_amount: money,
    shortfall_amount: money,
    rc_transferred_on: nullableString,
    assigned_user_name: nullableString,
    can_answer: z.boolean(),
    close_reason: nullableString,
    updated_at: z.string(),
  }),
);
export type BookingExchange = z.infer<typeof bookingExchangeSchema>[number];

export async function fetchBookingExchange(
  input: { bookingId?: string | null; customerId?: string | null },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_booking_exchange', {
    target_booking_id: input.bookingId ?? null,
    target_customer_id: input.customerId ?? null,
  });
  return bookingExchangeSchema.parse((await readRpc(request, signal)) ?? []);
}

const leadExchangeValueSchema = z
  .object({
    case_id: id,
    case_number: z.string(),
    status: z.enum(caseStatuses),
    value: money,
    agreed: z.boolean(),
    offer_valid_until: nullableString,
    vehicle: nullableString,
  })
  .nullable();
export type LeadExchangeValue = z.infer<typeof leadExchangeValueSchema>;

export async function fetchLeadExchangeValue(leadId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_lead_exchange_value', { target_lead_id: leadId });
  return leadExchangeValueSchema.parse((await readRpc(request, signal)) ?? null);
}

// ------------------------------------------------------------------ writes
async function call<T>(name: string, args: Record<string, unknown>, schema: z.ZodType<T>) {
  const { data, error } = await createClient().rpc(name, args);
  if (error) throw error;
  return schema.parse(data);
}
const caseResult = z
  .object({
    id,
    status: z.string(),
    version: z.coerce.number(),
    case_number: z.string().optional(),
    credit_amount: money.optional(),
  })
  .passthrough();

export type ExchangeVehicleInput = {
  registration?: string;
  brand?: string;
  model?: string;
  variant?: string;
  model_year?: number | null;
  fuel_type?: string;
  transmission?: string;
  odometer_km?: number | null;
  ownership?: string;
  colour?: string;
};

export function requestExchangeValuation(input: {
  leadId: string | null;
  bookingId: string | null;
  vehicleId: string | null;
  vehicle: ExchangeVehicleInput | null;
  expectedValue: number | null;
  note: string | null;
  requestId: string;
}) {
  return call(
    'request_exchange_valuation',
    {
      target_lead_id: input.leadId,
      target_booking_id: input.bookingId,
      target_vehicle_id: input.vehicleId,
      target_vehicle: input.vehicle,
      target_expected_value: input.expectedValue,
      target_note: input.note,
      target_request_id: input.requestId,
    },
    caseResult,
  );
}

export type CaseWorkAction =
  'TAKE' | 'RELEASE' | 'ASSIGN' | 'NOTE' | 'FOLLOWUP' | 'PRIORITY' | 'REOPEN';

export function updateExchangeCaseWork(input: {
  caseId: string;
  version: number;
  action: CaseWorkAction;
  note?: string | null;
  assignee?: string | null;
  followupAt?: string | null;
  priority?: string | null;
}) {
  return call(
    'update_exchange_case_work',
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

export function assignExchangeCases(input: { caseIds: string[]; assignee: string; note?: string }) {
  return call(
    'assign_exchange_cases',
    {
      target_case_ids: input.caseIds,
      target_assignee: input.assignee,
      target_note: input.note?.trim() || null,
    },
    z.object({ assigned: count, skipped: count }),
  );
}

export function scheduleExchangeInspection(input: {
  caseId: string;
  version: number;
  at: string;
  place: InspectionPlace;
  address: string | null;
  note: string | null;
}) {
  return call(
    'schedule_exchange_inspection',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_at: input.at,
      target_place: input.place,
      target_address: input.address,
      target_note: input.note,
    },
    caseResult,
  );
}

export type InspectionPayload = {
  items?: Array<{ code: string; grade: PointGrade | null; note: string | null }>;
  condition_grade?: ConditionGrade | null;
  note?: string | null;
  photo_file_ids?: string[];
  vehicle?: {
    registration?: string;
    variant?: string;
    model_year?: number | null;
    fuel_type?: string;
    transmission?: string;
    colour?: string;
    odometer_km?: number | null;
    owners_count?: number | null;
  };
  checks?: {
    rc_verified?: boolean | null;
    insurance_type?: InsuranceType | null;
    insurance_valid_until?: string | null;
    insurance_claims?: boolean | null;
    hypothecated?: boolean | null;
    loan_bank?: string | null;
    loan_outstanding?: number | null;
    challan_amount?: number | null;
  };
  complete?: boolean;
};

export function saveExchangeInspection(input: {
  caseId: string;
  version: number;
  inspection: InspectionPayload;
}) {
  return call(
    'save_exchange_inspection',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_inspection: input.inspection,
    },
    caseResult,
  );
}

export function proposeExchangePrice(input: {
  caseId: string;
  version: number;
  marketValue: number | null;
  refurbishment: number | null;
  proposedValue: number;
  note: string | null;
}) {
  return call(
    'propose_exchange_price',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_market_value: input.marketValue,
      target_refurbishment: input.refurbishment,
      target_proposed_value: input.proposedValue,
      target_note: input.note,
    },
    caseResult,
  );
}

export function decideExchangeApproval(input: {
  caseId: string;
  version: number;
  decision: 'APPROVE' | 'RETURN';
  value: number | null;
  note: string | null;
}) {
  return call(
    'decide_exchange_approval',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_decision: input.decision,
      target_value: input.value,
      target_note: input.note,
    },
    caseResult,
  );
}

export function makeExchangeOffer(input: {
  caseId: string;
  version: number;
  value: number | null;
  validUntil: string | null;
  channel: InformChannel | null;
  note: string | null;
}) {
  return call(
    'make_exchange_offer',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_value: input.value,
      target_valid_until: input.validUntil,
      target_channel: input.channel,
      target_note: input.note,
    },
    caseResult,
  );
}

export function answerExchangeOffer(input: {
  caseId: string;
  version: number;
  answer: 'ACCEPT' | 'REJECT';
  reason: string | null;
}) {
  return call(
    'answer_exchange_offer',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_answer: input.answer,
      target_reason: input.reason,
    },
    caseResult,
  );
}

export type PaperState = 'RECEIVED' | 'NOT_NEEDED' | 'OPEN';

export function setExchangePapers(input: {
  caseId: string;
  version: number;
  items: Array<{ id: string; state: PaperState; file_id?: string | null }>;
}) {
  return call(
    'set_exchange_papers',
    { target_case_id: input.caseId, expected_version: input.version, target_items: input.items },
    caseResult,
  );
}

export function completeExchangePickup(input: {
  caseId: string;
  version: number;
  pickup: {
    picked_up_at?: string | null;
    odometer_km: number;
    condition_same: boolean;
    loan_payoff_amount?: number | null;
    loan_payoff_bank?: string | null;
    loan_payoff_at?: string | null;
    note?: string | null;
    request_id: string;
  };
}) {
  return call(
    'complete_exchange_pickup',
    { target_case_id: input.caseId, expected_version: input.version, target_pickup: input.pickup },
    caseResult,
  );
}

export function recordExchangeRcTransfer(input: {
  caseId: string;
  version: number;
  action: 'SUBMIT' | 'COMPLETE';
  date: string;
  office: string | null;
  fileId: string | null;
  note: string | null;
}) {
  return call(
    'record_exchange_rc_transfer',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_action: input.action,
      target_date: input.date,
      target_office: input.office,
      target_file_id: input.fileId,
      target_note: input.note,
    },
    caseResult,
  );
}

export function closeExchangeCase(input: { caseId: string; version: number; reason: string }) {
  return call(
    'close_exchange_case',
    { target_case_id: input.caseId, expected_version: input.version, target_reason: input.reason },
    caseResult,
  );
}

export function saveExchangeSettings(input: {
  version: number | null;
  approvalLimit: number;
  offerValidDays: number;
  disabledPoints: string[];
}) {
  return call(
    'save_exchange_settings',
    {
      expected_version: input.version,
      target_settings: {
        approval_limit: input.approvalLimit,
        offer_valid_days: input.offerValidDays,
        disabled_points: input.disabledPoints,
      },
    },
    z.object({ version: z.coerce.number() }).passthrough(),
  );
}

// ------------------------------------------------------------------ errors and formatting
const exchangeErrors: Record<string, string> = {
  EXCHANGE_PERMISSION_REQUIRED: 'Your role cannot use the Exchange desk.',
  EXCHANGE_CASE_NOT_FOUND: 'This exchange is gone or outside your branches.',
  EXCHANGE_CASE_VERSION_CONFLICT:
    'Someone changed this exchange a moment ago. It has been refreshed.',
  EXCHANGE_CASE_NOT_YOURS: 'Take the case first, or ask the Exchange Manager to give it to you.',
  EXCHANGE_CASE_ALREADY_TAKEN: 'Someone else took this case a moment ago.',
  EXCHANGE_LEAD_REQUIRED: 'Only the Exchange Manager can do this.',
  EXCHANGE_CASE_CLOSED: 'The exchange is closed. The Exchange Manager can reopen it.',
  EXCHANGE_CASE_COMPLETED: 'The exchange is complete; it cannot change any more.',
  EXCHANGE_CASE_NOT_CLOSED: 'Only a cancelled or declined exchange can be reopened.',
  EXCHANGE_STEP_NOT_ALLOWED: 'That step does not fit where the exchange is now. Refresh the case.',
  EXCHANGE_ASSIGNEE_INVALID: 'That person does not work the Exchange desk in this branch.',
  EXCHANGE_REASON_REQUIRED: 'Give a reason (at least a few words).',
  EXCHANGE_NOTE_REQUIRED: 'Write the note first.',
  INVALID_EXCHANGE_ACTION: 'That action is not allowed here.',
  INVALID_EXCHANGE_FOLLOWUP: 'Pick a follow-up within the next 180 days.',
  INVALID_EXCHANGE_REQUEST:
    'Check the old car: registration up to 24 characters, a sensible year and km.',
  EXCHANGE_VEHICLE_DETAILS_REQUIRED:
    'Give the old car’s registration, make, model, year and kilometres.',
  EXCHANGE_VEHICLE_MISMATCH: 'That car does not belong to this customer.',
  EXCHANGE_ALREADY_OPEN: 'This enquiry already has an exchange open. Open it from Exchange.',
  EXCHANGE_LEAD_NOT_FOUND: 'This lead is gone or not yours.',
  EXCHANGE_BOOKING_NOT_FOUND: 'This booking is gone or not yours.',
  EXCHANGE_BOOKING_NOT_ACTIVE: 'The booking is cancelled or delivered.',
  EXCHANGE_LEAD_LOST: 'The lead is lost; reopen it before asking for a valuation.',
  EXCHANGE_LEAD_NEEDS_CUSTOMER: 'Link the lead to a customer first.',
  EXCHANGE_LEAD_NEEDS_BRANCH: 'The lead has no branch yet.',
  INVALID_EXCHANGE_INSPECTION:
    'Check the inspection: a date within 90 days, and the address when it is not at the showroom.',
  EXCHANGE_ALREADY_INSPECTED: 'The car is already inspected.',
  EXCHANGE_INSPECTION_INCOMPLETE:
    'Grade every point, and answer the overall condition, odometer, RC, insurance and loan.',
  EXCHANGE_LOAN_DETAILS_REQUIRED: 'The car is on loan: give the bank and the amount outstanding.',
  EXCHANGE_ALREADY_PRICED: 'The price is set; the inspection cannot change now.',
  EXCHANGE_NOT_INSPECTED: 'Finish the inspection before pricing the car.',
  INVALID_EXCHANGE_PRICE: 'Give the price in rupees.',
  EXCHANGE_AWAITING_APPROVAL: 'The price is waiting for the Exchange Manager’s approval.',
  INVALID_EXCHANGE_APPROVAL: 'Sending a price back needs a note.',
  EXCHANGE_NOT_AWAITING_APPROVAL: 'This price is not waiting for approval any more.',
  EXCHANGE_PRICE_RETURNED: 'The Manager sent the price back: look at it again and re-propose.',
  EXCHANGE_NOT_PRICED: 'Price the car before making an offer.',
  EXCHANGE_OFFER_NEEDS_APPROVAL:
    'That is above the approved price or your limit: propose it again for approval.',
  INVALID_EXCHANGE_OFFER: 'Pick an offer value and a validity within 60 days.',
  INVALID_EXCHANGE_ANSWER: 'Declining needs the customer’s reason.',
  EXCHANGE_OFFER_EXPIRED: 'The offer has expired. Make the offer again first.',
  INVALID_EXCHANGE_PAPERS: 'That papers change is not allowed.',
  EXCHANGE_PAPER_REQUIRED: 'This paper is required; it cannot be marked not needed.',
  EXCHANGE_PAPERS_MISSING: 'Some papers are still missing.',
  INVALID_EXCHANGE_PICKUP:
    'Check the pickup: kilometres, a date within the last 30 days and the payoff amount.',
  EXCHANGE_RECHECK_FAILED:
    'Confirm the car is as inspected. If it changed, make a lower offer instead.',
  EXCHANGE_NEEDS_BOOKING:
    'The old car is taken in against a booking. Sales books the new car first.',
  EXCHANGE_ODOMETER_BELOW_INSPECTION: 'The kilometres are lower than at the inspection.',
  EXCHANGE_LOAN_PAYOFF_REQUIRED: 'The car is on loan: record the payoff amount and the bank.',
  INVALID_EXCHANGE_TRANSFER: 'Give the date (not in the future) and the RTO office.',
  EXCHANGE_TRANSFER_NOT_FILED: 'File the transfer at the RTO first.',
  EXCHANGE_FILE_INVALID: 'Upload the file to this exchange first.',
  INVALID_EXCHANGE_SETTINGS: 'Approval limit in rupees and offer validity of 1–60 days.',
  EXCHANGE_SETTINGS_VERSION_CONFLICT:
    'The settings were changed a moment ago. They have been refreshed.',
  INVALID_EXCHANGE_QUERY: 'That filter is not valid.',
  INVALID_EXCHANGE_PERIOD: 'Pick a period of up to 400 days.',
  BRANCH_ACCESS_REQUIRED: 'That branch is outside your access.',
  DOCUMENT_UPLOAD_PRESIGN_FAILED:
    'The file could not be uploaded. Check its type (PDF or image) and size.',
  DOCUMENT_UPLOAD_TRANSFER_FAILED: 'The upload was interrupted. Try again.',
  DOCUMENT_UPLOAD_FINALIZE_FAILED: 'The upload could not be confirmed. Try again.',
  EXCHANGE_FILE_TOO_LARGE: 'The file is over 15 MB. Send a smaller scan or photo.',
  REPORT_EXPORT_PERMISSION_REQUIRED: 'Your role cannot export this report.',
};

export function exchangeErrorText(error: unknown) {
  const message = (error as { message?: string } | null)?.message ?? '';
  return exchangeErrors[message] ?? 'That did not work. Refresh and try again.';
}

export function isExchangeConflict(error: unknown) {
  const message = (error as { message?: string } | null)?.message ?? '';
  return message.endsWith('VERSION_CONFLICT') || message === 'EXCHANGE_CASE_ALREADY_TAKEN';
}

export function browserTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata';
  } catch {
    return 'Asia/Kolkata';
  }
}

export { rupees } from '@/features/insurance/insurance-api';
