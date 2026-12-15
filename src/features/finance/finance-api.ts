import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { readRpc } from '@/lib/supabase/read-rpc';

// The Finance desk (owner plan 2026-12-14, docs/finance/README.md): reads and writes go through
// the finance RPCs only. Payout figures arrive only for the Finance Manager.

const count = z.coerce.number().int().nonnegative();
const money = z.coerce.number().nullable();
const nullableString = z.string().nullable();

export const caseStatuses = [
  'DOCUMENTS_PENDING',
  'APPLICATION_SUBMITTED',
  'UNDER_REVIEW',
  'QUERY_RAISED',
  'APPROVED',
  'DO_RECEIVED',
  'DISBURSED',
  'REJECTED',
  'CANCELLED',
] as const;
export type FinanceCaseStatus = (typeof caseStatuses)[number];
export const caseStatusLabels: Record<FinanceCaseStatus, string> = {
  DOCUMENTS_PENDING: 'Documents pending',
  APPLICATION_SUBMITTED: 'Sent to lender',
  UNDER_REVIEW: 'Under review',
  QUERY_RAISED: 'Query from lender',
  APPROVED: 'Approved',
  DO_RECEIVED: 'DO received',
  DISBURSED: 'Disbursed',
  REJECTED: 'Rejected',
  CANCELLED: 'Cancelled',
};
export const caseStatusVariant: Record<
  FinanceCaseStatus,
  'warning' | 'info' | 'success' | 'secondary' | 'destructive' | 'indigo' | 'violet'
> = {
  DOCUMENTS_PENDING: 'warning',
  APPLICATION_SUBMITTED: 'info',
  UNDER_REVIEW: 'indigo',
  QUERY_RAISED: 'destructive',
  APPROVED: 'violet',
  DO_RECEIVED: 'success',
  DISBURSED: 'success',
  REJECTED: 'secondary',
  CANCELLED: 'secondary',
};

export const caseViews = [
  'MINE',
  'UNASSIGNED',
  'ATTENTION',
  'DOCUMENTS',
  'WITH_LENDER',
  'APPROVED',
  'DISBURSED',
  'CLOSED',
  'ALL',
] as const;
export type FinanceCaseView = (typeof caseViews)[number];
export const caseViewLabels: Record<FinanceCaseView, string> = {
  MINE: 'My cases',
  UNASSIGNED: 'Not taken',
  ATTENTION: 'Needs action',
  DOCUMENTS: 'Documents',
  WITH_LENDER: 'With lender',
  APPROVED: 'Approved / DO',
  DISBURSED: 'Disbursed',
  CLOSED: 'Closed',
  ALL: 'All',
};

export const caseSorts = [
  'action:asc',
  'updated:desc',
  'created:desc',
  'created:asc',
  'delivery:asc',
  'loan:desc',
] as const;
export type FinanceCaseSort = (typeof caseSorts)[number];

export const applicantTypes = ['SALARIED', 'SELF_EMPLOYED', 'COMPANY'] as const;
export type ApplicantType = (typeof applicantTypes)[number];
export const applicantTypeLabels: Record<ApplicantType | 'CO_APPLICANT', string> = {
  SALARIED: 'Salaried',
  SELF_EMPLOYED: 'Self-employed',
  COMPANY: 'Company',
  CO_APPLICANT: 'Co-applicant',
};

const branchSchema = z.object({ id: z.uuid(), name: z.string() });
export type FinanceBranch = z.infer<typeof branchSchema>;

const caseRowSchema = z.object({
  id: z.uuid(),
  status: z.enum(caseStatuses),
  version: z.coerce.number().int().positive(),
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
  applicant_type: z.string(),
  on_road_price: money,
  loan_amount: money,
  disbursed_amount: money,
  lender_names: nullableString,
  chosen_lender: nullableString,
  docs_total: count,
  docs_done: count,
  docs_rejected: count,
  assigned_user_id: z.uuid().nullable(),
  assigned_user_name: nullableString,
  due_at: nullableString,
  next_followup_at: nullableString,
  attention: nullableString,
  finance_cleared: z.boolean(),
  close_reason: nullableString,
  created_at: z.string(),
  updated_at: z.string(),
  last_activity_at: nullableString,
});
export type FinanceCaseRow = z.infer<typeof caseRowSchema>;

const casePageSchema = z.object({
  total: count,
  view_counts: z.record(z.string(), count),
  kpis: z.object({
    open: count,
    documents_pending: count,
    with_lender: count,
    queries: count,
    awaiting_disbursement: count,
    disbursed_month: count,
    disbursed_month_amount: z.coerce.number(),
  }),
  is_lead: z.boolean(),
  can_manage: z.boolean(),
  viewer_id: z.uuid(),
  branches: z.array(branchSchema),
  rows: z.array(caseRowSchema),
});
export type FinanceCasePage = z.infer<typeof casePageSchema>;

export type FinanceCaseQuery = {
  view: FinanceCaseView;
  branchId: string;
  lenderId: string;
  assignee: string;
  search: string;
  from: string;
  to: string;
  sort: FinanceCaseSort;
  page: number;
  pageSize: 25 | 50 | 100;
};

export async function fetchFinanceCases(query: FinanceCaseQuery, signal?: AbortSignal) {
  const request = createClient().rpc('get_finance_case_page', {
    target_view: query.view,
    target_branch_id: query.branchId || null,
    target_lender_id: query.lenderId || null,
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

const documentSchema = z.object({
  id: z.uuid(),
  document_type: z.string(),
  applicant_role: z.enum(['APPLICANT', 'CO_APPLICANT']),
  required: z.boolean(),
  status: z.enum(['MISSING', 'RECEIVED', 'VERIFIED', 'REJECTED']),
  version: z.coerce.number().int().positive(),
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
export type FinanceDocument = z.infer<typeof documentSchema>;

export const applicationStatuses = [
  'SUBMITTED',
  'UNDER_REVIEW',
  'QUERY_RAISED',
  'APPROVED',
  'REJECTED',
  'WITHDRAWN',
] as const;
export type ApplicationStatus = (typeof applicationStatuses)[number];
export const applicationStatusLabels: Record<ApplicationStatus, string> = {
  SUBMITTED: 'Submitted',
  UNDER_REVIEW: 'Under review',
  QUERY_RAISED: 'Query raised',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
  WITHDRAWN: 'Withdrawn',
};

const applicationSchema = z.object({
  id: z.uuid(),
  lender_id: z.uuid().nullable(),
  lender_name: z.string(),
  customer_own_bank: z.boolean(),
  scheme_id: z.uuid().nullable(),
  scheme_name: nullableString,
  application_number: nullableString,
  status: z.enum(applicationStatuses),
  version: z.coerce.number().int().positive(),
  requested_amount: money,
  sanctioned_amount: money,
  interest_rate: money,
  tenure_months: z.coerce.number().int().nullable(),
  emi: money,
  processing_fee: money,
  total_interest: money,
  query_text: nullableString,
  query_raised_at: nullableString,
  query_resolved_at: nullableString,
  rejection_reason: nullableString,
  submitted_at: nullableString,
  decided_at: nullableString,
  chosen: z.boolean(),
});
export type FinanceApplication = z.infer<typeof applicationSchema>;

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
export type FinanceEvent = z.infer<typeof eventSchema>;

const caseDetailSchema = z.object({
  id: z.uuid(),
  organization_id: z.uuid(),
  status: z.enum(caseStatuses),
  version: z.coerce.number().int().positive(),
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
  finance_cleared: z.boolean(),
  booking: z.object({
    id: z.uuid(),
    booking_number: z.string(),
    status: z.string(),
    booking_amount: money,
    total_value: money,
    expected_delivery_date: nullableString,
    lead_id: z.uuid().nullable(),
    created_at: z.string(),
    color: nullableString,
    consultant_id: z.uuid().nullable(),
    consultant_name: nullableString,
    vehicle: nullableString,
    payments: z
      .object({
        payable: money.optional(),
        paid: money.optional(),
        balance: money.optional(),
        status: z.string().optional(),
      })
      .passthrough()
      .nullable(),
  }),
  customer: z.object({
    id: z.uuid(),
    name: z.string(),
    phone: nullableString,
    email: nullableString,
  }),
  loan: z.object({
    applicant_type: z.enum(applicantTypes),
    has_co_applicant: z.boolean(),
    co_applicant_name: nullableString,
    co_applicant_relation: nullableString,
    credit_score: z.coerce.number().int().nullable(),
    monthly_income: money,
    existing_emi: money,
    employer_name: nullableString,
    on_road_price: money,
    loan_amount: money,
    down_payment: money,
    tenure_months: z.coerce.number().int().nullable(),
    interest_rate: money,
    emi: money,
    processing_fee: money,
    foir_percent: money,
    margin_money: money,
  }),
  chosen_application_id: z.uuid().nullable(),
  do: z.object({
    number: nullableString,
    amount: money,
    date: nullableString,
    file_id: z.uuid().nullable(),
    hypothecation_bank: nullableString,
  }),
  disbursement: z.object({
    amount: money,
    at: nullableString,
    utr: nullableString,
    payment_id: z.uuid().nullable(),
  }),
  payout: z
    .object({
      percent: money,
      expected: money,
      received: money,
      received_at: nullableString,
      reference: nullableString,
    })
    .nullable(),
  documents: z.array(documentSchema),
  applications: z.array(applicationSchema),
  events: z.array(eventSchema),
  permissions: z.object({
    is_lead: z.boolean(),
    can_work: z.boolean(),
    can_take: z.boolean(),
    can_upload: z.boolean(),
    can_download: z.boolean(),
  }),
});
export type FinanceCaseDetail = z.infer<typeof caseDetailSchema>;

export async function fetchFinanceCase(caseId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_finance_case_detail', { target_case_id: caseId });
  return caseDetailSchema.parse(await readRpc(request, signal));
}

export async function fetchFinanceAssignees(branchId: string | null, signal?: AbortSignal) {
  const request = createClient().rpc('get_finance_assignees', { target_branch_id: branchId });
  return z
    .array(z.object({ id: z.uuid(), name: z.string(), role: nullableString, open_cases: count }))
    .parse((await readRpc(request, signal)) ?? []);
}

const schemeSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  interest_rate: money,
  max_tenure_months: z.coerce.number().int().nullable(),
  valid_until: nullableString,
  model_ids: z.array(z.uuid()).nullable(),
  notes: nullableString,
  active: z.boolean(),
  version: z.coerce.number().int().positive(),
  expired: z.boolean(),
});
export type FinanceScheme = z.infer<typeof schemeSchema>;

const lenderSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  lender_type: z.enum(['BANK', 'NBFC', 'CAPTIVE', 'OTHER']),
  branch_ids: z.array(z.uuid()).nullable(),
  branch_names: nullableString,
  contact_name: nullableString,
  contact_phone: nullableString,
  contact_email: nullableString,
  notes: nullableString,
  active: z.boolean(),
  version: z.coerce.number().int().positive(),
  payout_percent: money,
  applications: count,
  approved: count,
  rejected: count,
  approval_rate: money,
  avg_days_to_decide: money,
  schemes: z.array(schemeSchema),
});
export type FinanceLender = z.infer<typeof lenderSchema>;
export const lenderTypeLabels: Record<FinanceLender['lender_type'], string> = {
  BANK: 'Bank',
  NBFC: 'NBFC',
  CAPTIVE: 'Captive (car maker)',
  OTHER: 'Other',
};

const lendersSchema = z.object({
  is_lead: z.boolean(),
  branches: z.array(branchSchema),
  models: z.array(z.object({ id: z.uuid(), name: z.string() })),
  rows: z.array(lenderSchema),
});
export type FinanceLenders = z.infer<typeof lendersSchema>;

export async function fetchFinanceLenders(includeInactive: boolean, signal?: AbortSignal) {
  const request = createClient().rpc('get_finance_lenders', { include_inactive: includeInactive });
  return lendersSchema.parse(await readRpc(request, signal));
}

const documentTypesSchema = z.object({
  is_lead: z.boolean(),
  rows: z.array(
    z.object({
      id: z.uuid(),
      applicant_type: z.enum(['SALARIED', 'SELF_EMPLOYED', 'COMPANY', 'CO_APPLICANT']),
      name: z.string(),
      required: z.boolean(),
      sort_order: z.coerce.number().int(),
      active: z.boolean(),
      version: z.coerce.number().int().positive(),
    }),
  ),
});
export type FinanceDocumentTypes = z.infer<typeof documentTypesSchema>;

export async function fetchFinanceDocumentTypes(signal?: AbortSignal) {
  const request = createClient().rpc('get_finance_document_types');
  return documentTypesSchema.parse(await readRpc(request, signal));
}

const dashboardSchema = z.object({
  period: z.object({ from: z.string(), to: z.string() }),
  is_lead: z.boolean(),
  branches: z.array(branchSchema),
  kpis: z.object({
    open: count,
    mine_open: count,
    unassigned: count,
    documents_pending: count,
    with_lender: count,
    queries: count,
    awaiting_disbursement: count,
    do_received: count,
    needs_action: count,
    disbursed_count: count,
    disbursed_amount: z.coerce.number(),
    bookings: count,
    bookings_with_finance: count,
    penetration_percent: money,
    approval_rate: money,
    avg_days_to_disburse: money,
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
  lenders: z.array(
    z.object({ lender: z.string(), submitted: count, approved: count, rejected: count }),
  ),
  daily: z.array(
    z.object({ day: z.string(), opened: count, disbursed: count, amount: z.coerce.number() }),
  ),
  team: z
    .array(
      z.object({
        user_id: z.uuid(),
        name: nullableString,
        open: count,
        needs_action: count,
        queries: count,
        disbursed: count,
      }),
    )
    .nullable(),
  payout: z
    .object({ expected: z.coerce.number(), received: z.coerce.number(), pending_cases: count })
    .nullable(),
});
export type FinanceDashboard = z.infer<typeof dashboardSchema>;

export async function fetchFinanceDashboard(
  input: { from: string; to: string; branchId: string },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_finance_dashboard', {
    target_from_date: input.from || null,
    target_to_date: input.to || null,
    target_branch_id: input.branchId || null,
  });
  return dashboardSchema.parse(await readRpc(request, signal));
}

const performanceSchema = z.object({
  period: z.object({ from: z.string(), to: z.string() }),
  person: z.object({ id: z.uuid(), name: nullableString }),
  is_lead: z.boolean(),
  kpis: z.object({
    open_now: count,
    taken: count,
    applications_sent: count,
    approved: count,
    rejected: count,
    approval_rate: money,
    queries_answered: count,
    do_received: count,
    disbursed: count,
    disbursed_amount: z.coerce.number(),
    avg_days_booking_to_disbursal: money,
  }),
  daily: z.array(z.object({ day: z.string(), sent: count, approved: count, disbursed: count })),
  lenders: z.array(z.object({ lender: z.string(), sent: count, approved: count, rejected: count })),
  people: z
    .array(
      z.object({
        user_id: z.uuid(),
        name: nullableString,
        open_now: count,
        applications_sent: count,
        approved: count,
        disbursed: count,
        disbursed_amount: z.coerce.number(),
      }),
    )
    .nullable(),
});
export type FinancePerformance = z.infer<typeof performanceSchema>;

export async function fetchFinancePerformance(
  input: { from: string; to: string; userId: string },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_finance_performance', {
    target_from_date: input.from || null,
    target_to_date: input.to || null,
    target_user_id: input.userId || null,
  });
  return performanceSchema.parse(await readRpc(request, signal));
}

export const activityAreas = ['ALL', 'CASES', 'DOCUMENTS', 'MONEY', 'LENDERS'] as const;
export type ActivityArea = (typeof activityAreas)[number];
const activitySchema = z.object({
  total: count,
  area_counts: z.record(z.string(), count),
  people: z.array(z.object({ id: z.uuid(), name: nullableString })),
  rows: z.array(
    z.object({
      id: z.coerce.string(),
      action: z.string(),
      area: z.string(),
      created_at: z.string(),
      actor_name: nullableString,
      case_id: z.uuid().nullable(),
      case_number: nullableString,
      customer_name: nullableString,
      metadata: z.record(z.string(), z.unknown()).nullable(),
    }),
  ),
});
export type FinanceActivity = z.infer<typeof activitySchema>;

export async function fetchFinanceActivity(
  input: {
    area: ActivityArea;
    actor: string;
    from: string;
    to: string;
    search: string;
    page: number;
    pageSize: number;
  },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_finance_activity_log', {
    target_area: input.area,
    target_actor: input.actor || null,
    target_from_date: input.from || null,
    target_to_date: input.to || null,
    target_search: input.search.trim() || null,
    page_number: input.page,
    page_size: input.pageSize,
  });
  return activitySchema.parse(await readRpc(request, signal));
}

// ------------------------------------------------------------------ Sales side
const bookingFinanceSchema = z.array(
  z.object({
    id: z.uuid(),
    branch_id: z.uuid(),
    case_number: z.string(),
    booking_id: z.uuid(),
    booking_number: z.string(),
    status: z.enum(caseStatuses),
    finance_cleared: z.boolean(),
    assigned_user_name: nullableString,
    lenders: nullableString,
    chosen_lender: nullableString,
    open_query: nullableString,
    loan_amount: money,
    emi: money,
    tenure_months: z.coerce.number().int().nullable(),
    interest_rate: money,
    do_number: nullableString,
    disbursed_amount: money,
    close_reason: nullableString,
    updated_at: z.string(),
    can_upload: z.boolean(),
    documents: z.array(
      z.object({
        id: z.uuid(),
        document_type: z.string(),
        applicant_role: z.enum(['APPLICANT', 'CO_APPLICANT']),
        required: z.boolean(),
        status: z.enum(['MISSING', 'RECEIVED', 'VERIFIED', 'REJECTED']),
        version: z.coerce.number().int().positive(),
        reject_reason: nullableString,
      }),
    ),
  }),
);
export type BookingFinance = z.infer<typeof bookingFinanceSchema>[number];

export async function fetchBookingFinance(
  input: { bookingId?: string; customerId?: string },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_booking_finance', {
    target_booking_id: input.bookingId ?? null,
    target_customer_id: input.customerId ?? null,
  });
  return bookingFinanceSchema.parse((await readRpc(request, signal)) ?? []);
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

export function updateFinanceCaseWork(input: {
  caseId: string;
  version: number;
  action: CaseWorkAction;
  note?: string | null;
  assignee?: string | null;
  followupAt?: string | null;
  priority?: string | null;
}) {
  return call(
    'update_finance_case_work',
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

export function assignFinanceCases(input: { caseIds: string[]; assignee: string; note?: string }) {
  return call(
    'assign_finance_cases',
    {
      target_case_ids: input.caseIds,
      target_assignee: input.assignee,
      target_note: input.note ?? null,
    },
    z.object({ assigned: count, skipped: count }),
  );
}

export type LoanPatch = Partial<{
  applicant_type: ApplicantType;
  has_co_applicant: boolean;
  co_applicant_name: string | null;
  co_applicant_relation: string | null;
  credit_score: number | null;
  monthly_income: number | null;
  existing_emi: number | null;
  employer_name: string | null;
  on_road_price: number | null;
  loan_amount: number | null;
  down_payment: number | null;
  tenure_months: number | null;
  interest_rate: number | null;
  emi: number | null;
  processing_fee: number | null;
}>;

export function updateFinanceLoan(input: { caseId: string; version: number; loan: LoanPatch }) {
  return call(
    'update_finance_loan',
    { target_case_id: input.caseId, expected_version: input.version, target_loan: input.loan },
    caseResult,
  );
}

export type DocumentAction =
  'ATTACH' | 'SEEN_OFFLINE' | 'VERIFY' | 'REJECT' | 'RESET' | 'WAIVE' | 'REQUIRE';

export function setFinanceDocument(input: {
  documentId: string;
  version: number;
  action: DocumentAction;
  objectFileId?: string | null;
  reason?: string | null;
}) {
  return call(
    'set_finance_document',
    {
      target_document_id: input.documentId,
      expected_version: input.version,
      target_action: input.action,
      target_object_file_id: input.objectFileId ?? null,
      target_reason: input.reason ?? null,
    },
    z.object({ id: z.uuid(), status: z.string(), version: z.coerce.number() }),
  );
}

export function addFinanceDocument(input: {
  caseId: string;
  name: string;
  applicantRole: 'APPLICANT' | 'CO_APPLICANT';
  required: boolean;
}) {
  return call(
    'add_finance_document',
    {
      target_case_id: input.caseId,
      target_name: input.name,
      target_applicant_role: input.applicantRole,
      target_required: input.required,
    },
    z.object({ id: z.uuid() }),
  );
}

export type ApplicationInput = {
  lender_id?: string | null;
  lender_name?: string | null;
  customer_own_bank?: boolean;
  scheme_id?: string | null;
  application_number?: string | null;
  requested_amount?: number | null;
  interest_rate?: number | null;
  tenure_months?: number | null;
  submitted_at?: string | null;
};

export function saveFinanceApplication(input: {
  caseId: string;
  applicationId?: string | null;
  version?: number | null;
  application: ApplicationInput;
  overrideNote?: string | null;
}) {
  return call(
    'save_finance_application',
    {
      target_case_id: input.caseId,
      target_application_id: input.applicationId ?? null,
      expected_version: input.version ?? null,
      target_application: input.application,
      target_override_note: input.overrideNote ?? null,
    },
    caseResult,
  );
}

export type ApplicationAction =
  'UNDER_REVIEW' | 'QUERY' | 'QUERY_ANSWERED' | 'APPROVE' | 'REJECT' | 'WITHDRAW';

export function updateFinanceApplication(input: {
  applicationId: string;
  version: number;
  action: ApplicationAction;
  details?: Record<string, string | number | null>;
}) {
  return call(
    'update_finance_application',
    {
      target_application_id: input.applicationId,
      expected_version: input.version,
      target_action: input.action,
      target_details: input.details ?? {},
    },
    caseResult,
  );
}

export function chooseFinanceApplication(input: {
  caseId: string;
  version: number;
  applicationId: string;
}) {
  return call(
    'choose_finance_application',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_application_id: input.applicationId,
    },
    caseResult,
  );
}

export function recordFinanceDo(input: {
  caseId: string;
  version: number;
  number: string;
  amount: number;
  date: string;
  fileId?: string | null;
  hypothecationBank?: string | null;
}) {
  return call(
    'record_finance_do',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_do_number: input.number,
      target_do_amount: input.amount,
      target_do_date: input.date,
      target_file_id: input.fileId ?? null,
      target_hypothecation_bank: input.hypothecationBank ?? null,
    },
    caseResult,
  );
}

export function recordFinanceDisbursement(input: {
  caseId: string;
  version: number;
  amount: number;
  disbursedAt: string;
  utr?: string | null;
  requestId: string;
}) {
  return call(
    'record_finance_disbursement',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_amount: input.amount,
      target_disbursed_at: input.disbursedAt,
      target_utr: input.utr ?? null,
      target_request_id: input.requestId,
    },
    caseResult.extend({ posted: money.optional(), replayed: z.boolean().optional() }),
  );
}

export function recordFinancePayout(input: {
  caseId: string;
  percent: number | null;
  expected: number | null;
  received: number | null;
  receivedAt: string | null;
  reference: string | null;
}) {
  return call(
    'record_finance_payout',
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

export function closeFinanceCase(input: {
  caseId: string;
  version: number;
  outcome: 'REJECTED' | 'CANCELLED';
  reason: string;
  financeNotNeeded: boolean;
}) {
  return call(
    'close_finance_case',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_outcome: input.outcome,
      target_reason: input.reason,
      target_finance_not_needed: input.financeNotNeeded,
    },
    caseResult,
  );
}

export function logFinanceCustomerMessage(input: {
  caseId: string;
  kind: 'DOCUMENTS' | 'OFFERS';
  channel: 'WHATSAPP' | 'SMS' | 'EMAIL' | 'CALL' | 'OTHER';
  mode: 'MANUAL' | 'PREVIEW';
  note?: string | null;
}) {
  return call(
    'log_finance_customer_message',
    {
      target_case_id: input.caseId,
      target_kind: input.kind,
      target_channel: input.channel,
      target_mode: input.mode,
      target_note: input.note ?? null,
    },
    z.object({ message: z.string(), logged: z.boolean().optional() }),
  );
}

export function saveFinanceLender(input: {
  lenderId: string | null;
  version: number | null;
  lender: Record<string, unknown>;
}) {
  return call(
    'save_finance_lender',
    {
      target_lender_id: input.lenderId,
      expected_version: input.version,
      target_lender: input.lender,
    },
    z.object({ id: z.uuid(), version: z.coerce.number() }),
  );
}

export function saveFinanceLenderScheme(input: {
  schemeId: string | null;
  version: number | null;
  lenderId: string;
  scheme: Record<string, unknown>;
}) {
  return call(
    'save_finance_lender_scheme',
    {
      target_scheme_id: input.schemeId,
      expected_version: input.version,
      target_lender_id: input.lenderId,
      target_scheme: input.scheme,
    },
    z.object({ id: z.uuid() }),
  );
}

export function saveFinanceDocumentType(input: {
  typeId: string | null;
  version: number | null;
  applicantType: string;
  name: string;
  required: boolean;
  sortOrder: number;
  active: boolean;
}) {
  return call(
    'save_finance_document_type',
    {
      target_type_id: input.typeId,
      expected_version: input.version,
      target_applicant_type: input.applicantType,
      target_name: input.name,
      target_required: input.required,
      target_sort_order: input.sortOrder,
      target_active: input.active,
    },
    z.object({ id: z.uuid() }),
  );
}

// ------------------------------------------------------------------ errors in words
const financeErrors: Record<string, string> = {
  FINANCE_PERMISSION_REQUIRED: 'You do not have Finance access. Ask your Client Admin.',
  FINANCE_LEAD_REQUIRED: 'Only the Finance Manager can do this.',
  FINANCE_CASE_NOT_FOUND: 'This case is not in your branches any more. Refresh the list.',
  FINANCE_CASE_NOT_YOURS: 'This case is not yours. Take it first, or ask the Finance Manager.',
  FINANCE_CASE_VERSION_CONFLICT:
    'Someone else changed this case a moment ago. It has been refreshed — check it and try again.',
  FINANCE_CASE_ALREADY_TAKEN: 'Someone else took this case just now.',
  FINANCE_CASE_CLOSED: 'This case is closed. Reopen it first if it needs more work.',
  FINANCE_CASE_NOT_CLOSED: 'Only a rejected or cancelled case can be reopened.',
  FINANCE_ASSIGNEE_INVALID: 'That person does not work Finance in this branch.',
  FINANCE_REASON_REQUIRED: 'Write a short reason (at least 5 characters).',
  FINANCE_NOTE_REQUIRED: 'Write the note first.',
  INVALID_FINANCE_FOLLOWUP: 'Pick a follow-up within the next 6 months.',
  INVALID_FINANCE_LOAN: 'Check the loan figures: numbers only, and within normal limits.',
  INVALID_FINANCE_ACTION: 'That action is not allowed here.',
  FINANCE_DOCUMENT_NOT_FOUND: 'That document is no longer on the case. Refresh it.',
  FINANCE_DOCUMENT_VERSION_CONFLICT:
    'Someone else changed this document a moment ago. It has been refreshed.',
  FINANCE_DOCUMENT_UPLOAD_DENIED:
    'You can add documents only to cases you work, or to your own customers’ bookings.',
  FINANCE_DOCUMENT_FILE_INVALID: 'The file did not finish uploading. Try again.',
  FINANCE_DOCUMENT_NOT_RECEIVED: 'Attach the file before verifying it.',
  FINANCE_DOCUMENT_EXISTS: 'That document is already on the checklist.',
  INVALID_FINANCE_DOCUMENT: 'Give the document a name (2–120 characters).',
  FINANCE_DOCUMENTS_INCOMPLETE:
    'Some required documents are still missing or rejected. Collect them, or say why it can go without them.',
  FINANCE_LENDER_INVALID: 'Pick an active lender, or name the customer’s own bank.',
  FINANCE_SCHEME_INVALID: 'That scheme has ended or is not for this lender.',
  FINANCE_APPLICATION_EXISTS: 'There is already a live application with this lender.',
  FINANCE_APPLICATION_NOT_FOUND: 'That application is gone. Refresh the case.',
  FINANCE_APPLICATION_VERSION_CONFLICT:
    'This application was changed a moment ago. It has been refreshed.',
  FINANCE_APPLICATION_CLOSED: 'This application is already decided.',
  FINANCE_APPLICATION_CHOSEN:
    'This is the chosen offer. Choose another offer before withdrawing it.',
  FINANCE_APPLICATION_NOT_APPROVED: 'Only an approved offer can be chosen.',
  FINANCE_APPROVAL_DETAILS_REQUIRED: 'Enter the sanctioned amount, rate and tenure.',
  FINANCE_QUERY_TEXT_REQUIRED: 'Write what the lender asked for.',
  FINANCE_NO_OPEN_QUERY: 'There is no open query on this application.',
  FINANCE_ALREADY_APPROVED:
    'The loan is already approved. Close or reopen the case to apply elsewhere.',
  FINANCE_DO_ALREADY_RECEIVED: 'The DO is in already; the chosen offer can no longer change.',
  FINANCE_NOT_APPROVED: 'Choose the approved offer first.',
  INVALID_FINANCE_DO: 'Enter the DO number, amount and a date from the last year.',
  INVALID_FINANCE_DISBURSEMENT: 'Enter the amount and a disbursal date that is not in the future.',
  INVALID_FINANCE_PAYOUT: 'Payout % must be 0–20, and a received amount needs its date.',
  INVALID_FINANCE_APPLICATION: 'Check the application figures.',
  INVALID_FINANCE_LENDER: 'Give the lender a name (2–120 characters) and a payout of 0–20%.',
  FINANCE_LENDER_EXISTS: 'A lender with this name already exists.',
  FINANCE_LENDER_NOT_FOUND: 'That lender is gone. Refresh the list.',
  FINANCE_LENDER_VERSION_CONFLICT: 'This lender was changed a moment ago. It has been refreshed.',
  FINANCE_SCHEME_VERSION_CONFLICT: 'This scheme was changed a moment ago. It has been refreshed.',
  INVALID_FINANCE_SCHEME: 'Give the scheme a name, and a rate of 0–40%.',
  FINANCE_DOCUMENT_TYPE_VERSION_CONFLICT:
    'This checklist item was changed a moment ago. It has been refreshed.',
  BRANCH_ACCESS_REQUIRED: 'That branch is outside your access.',
  INVALID_FINANCE_MESSAGE: 'Pick how it was sent.',
  DOCUMENT_UPLOAD_PRESIGN_FAILED:
    'The file could not be uploaded. Check its type (PDF or image) and size.',
  DOCUMENT_UPLOAD_TRANSFER_FAILED: 'The upload was interrupted. Try again.',
  DOCUMENT_UPLOAD_FINALIZE_FAILED: 'The upload could not be confirmed. Try again.',
};

export function financeErrorText(error: unknown) {
  const message = (error as { message?: string } | null)?.message ?? '';
  return financeErrors[message] ?? 'That did not work. Refresh and try again.';
}

export function isFinanceConflict(error: unknown) {
  const message = (error as { message?: string } | null)?.message ?? '';
  return message.endsWith('VERSION_CONFLICT') || message === 'FINANCE_CASE_ALREADY_TAKEN';
}

export function rupees(value: number | null | undefined) {
  if (value === null || value === undefined) return '—';
  return `₹${Math.round(value).toLocaleString('en-IN')}`;
}

/** Reducing-balance EMI, the same formula as app_private.finance_emi. */
export function emiFor(principal: number, annualRate: number, months: number) {
  if (!(principal > 0) || !(months > 0) || annualRate < 0) return null;
  if (annualRate === 0) return Math.round((principal / months) * 100) / 100;
  const rate = annualRate / 1200;
  const factor = Math.pow(1 + rate, months);
  return Math.round(((principal * rate * factor) / (factor - 1)) * 100) / 100;
}
