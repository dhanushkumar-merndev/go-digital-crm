import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { readRpc } from '@/lib/supabase/read-rpc';

// The RTO desk (owner plan 2026-12-16, docs/rto/README.md): reads and writes go through the RTO
// RPCs only. Collected vs paid (the quotation's RTO line against what was paid) arrives only for
// the RTO Manager.

const count = z.coerce.number().int().nonnegative();
const money = z.coerce.number().nullable();
const nullableString = z.string().nullable();
const version = z.coerce.number().int().positive();

export const caseStatuses = [
  'DOCUMENTS',
  'SUBMITTED',
  'QUERY_RAISED',
  'TEMPORARY',
  'REGISTERED',
  'COMPLETED',
  'CANCELLED',
] as const;
export type RtoCaseStatus = (typeof caseStatuses)[number];
export const caseStatusLabels: Record<RtoCaseStatus, string> = {
  DOCUMENTS: 'Documents',
  SUBMITTED: 'On Vahan',
  QUERY_RAISED: 'Query raised',
  TEMPORARY: 'Temporary',
  REGISTERED: 'Registered',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
};
export const caseStatusVariant: Record<
  RtoCaseStatus,
  'warning' | 'info' | 'success' | 'secondary' | 'indigo' | 'violet' | 'teal' | 'rose'
> = {
  DOCUMENTS: 'warning',
  SUBMITTED: 'info',
  QUERY_RAISED: 'rose',
  TEMPORARY: 'violet',
  REGISTERED: 'teal',
  COMPLETED: 'success',
  CANCELLED: 'secondary',
};

export const caseViews = [
  'MINE',
  'UNASSIGNED',
  'ATTENTION',
  'DOCUMENTS',
  'READY',
  'VAHAN',
  'QUERY',
  'TEMPORARY',
  'REGISTERED',
  'COMPLETED',
  'CLOSED',
  'ALL',
] as const;
export type RtoCaseView = (typeof caseViews)[number];
export const caseViewLabels: Record<RtoCaseView, string> = {
  MINE: 'My cases',
  UNASSIGNED: 'Not taken',
  ATTENTION: 'Needs action',
  DOCUMENTS: 'Documents',
  READY: 'Ready to submit',
  VAHAN: 'On Vahan',
  QUERY: 'Query raised',
  TEMPORARY: 'Temporary',
  REGISTERED: 'Registered',
  COMPLETED: 'Completed',
  CLOSED: 'Closed',
  ALL: 'All',
};

export const caseSorts = [
  'action:asc',
  'updated:desc',
  'created:desc',
  'created:asc',
  'delivery:asc',
] as const;
export type RtoCaseSort = (typeof caseSorts)[number];

export const registrationTypes = ['PERMANENT', 'TEMPORARY', 'BH'] as const;
export type RegistrationType = (typeof registrationTypes)[number];
export const registrationTypeLabels: Record<RegistrationType, string> = {
  PERMANENT: 'Permanent, at the dealer',
  TEMPORARY: 'Temporary — customer registers in another state',
  BH: 'BH (Bharat) series',
};
export const registrationTypeShort: Record<RegistrationType, string> = {
  PERMANENT: 'Permanent',
  TEMPORARY: 'Temporary',
  BH: 'BH series',
};

export const buyerTypes = ['INDIVIDUAL', 'COMPANY'] as const;
export type RtoBuyerType = (typeof buyerTypes)[number];
export const buyerTypeLabels: Record<RtoBuyerType, string> = {
  INDIVIDUAL: 'Individual',
  COMPANY: 'Company',
};

export const fuels = ['PETROL', 'DIESEL', 'CNG', 'ELECTRIC', 'HYBRID'] as const;
export const fuelLabels: Record<string, string> = {
  PETROL: 'Petrol',
  DIESEL: 'Diesel',
  CNG: 'CNG',
  ELECTRIC: 'Electric',
  HYBRID: 'Hybrid',
};

export const docGroups = [
  'INDIVIDUAL',
  'COMPANY',
  'LOAN',
  'BH',
  'TEMPORARY',
  'CHOICE_NUMBER',
] as const;
export type RtoDocGroup = (typeof docGroups)[number];
export const docGroupLabels: Record<RtoDocGroup, string> = {
  INDIVIDUAL: 'Registration papers',
  COMPANY: 'Company papers',
  LOAN: 'Loan (hypothecation)',
  BH: 'BH series',
  TEMPORARY: 'Temporary registration',
  CHOICE_NUMBER: 'Choice number',
};

export const feeCodes = [
  'ROAD_TAX',
  'REGISTRATION',
  'SMART_CARD',
  'HSRP',
  'TR',
  'CESS',
  'CHOICE_NUMBER',
  'OTHER',
] as const;
export type FeeCode = (typeof feeCodes)[number];
export const feeCodeLabels: Record<FeeCode, string> = {
  ROAD_TAX: 'Road tax',
  REGISTRATION: 'Registration fee',
  SMART_CARD: 'Smart card (RC)',
  HSRP: 'Number plate (HSRP)',
  TR: 'Temporary registration',
  CESS: 'Cess',
  CHOICE_NUMBER: 'Choice number',
  OTHER: 'Other',
};

export const paymentModes = ['ONLINE', 'DD', 'CASH', 'OTHER'] as const;
export type RtoPaymentMode = (typeof paymentModes)[number];
export const paymentModeLabels: Record<RtoPaymentMode, string> = {
  ONLINE: 'Online (Vahan e-payment)',
  DD: 'Demand draft',
  CASH: 'Cash at the counter',
  OTHER: 'Other',
};

export const plateStages = ['TO_ORDER', 'ORDERED', 'RECEIVED', 'FITTED', 'UPLOADED'] as const;
export const plateStageLabels: Record<string, string> = {
  TO_ORDER: 'Plate to order',
  ORDERED: 'Plate ordered',
  RECEIVED: 'Plate received',
  FITTED: 'Plate fitted',
  UPLOADED: 'Fitment on Vahan',
};
export const rcStageLabels: Record<string, string> = {
  AWAITED: 'RC awaited',
  DISPATCHED: 'RC posted by RTO',
  RECEIVED: 'RC at showroom',
  HANDED: 'RC handed over',
};

export const plateRcViews = [
  'PLATE_ORDER',
  'PLATE_RECEIVE',
  'PLATE_FIT',
  'FITMENT_UPLOAD',
  'RC_RECEIVE',
  'RC_HAND',
] as const;
export type PlateRcView = (typeof plateRcViews)[number];
export const plateRcViewLabels: Record<PlateRcView, string> = {
  PLATE_ORDER: 'Plates to order',
  PLATE_RECEIVE: 'Plates to receive',
  PLATE_FIT: 'Plates to fit',
  FITMENT_UPLOAD: 'Fitment to upload',
  RC_RECEIVE: 'RC to receive',
  RC_HAND: 'RC to hand over',
};

const branchSchema = z.object({ id: z.uuid(), name: z.string() });
export type RtoBranch = z.infer<typeof branchSchema>;
const officeOptionSchema = z.object({
  id: z.uuid(),
  code: z.string(),
  name: z.string(),
  state_code: z.string().optional(),
});
export type RtoOfficeOption = z.infer<typeof officeOptionSchema>;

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
  registration_type: z.enum(registrationTypes),
  office_code: nullableString,
  office_name: nullableString,
  registration_number: nullableString,
  registered_at: nullableString,
  tr_number: nullableString,
  tr_valid_until: nullableString,
  application_number: nullableString,
  submitted_at: nullableString,
  query_count: count,
  docs_total: count,
  docs_done: count,
  docs_rejected: count,
  estimated_amount: money,
  paid_amount: money,
  tax_paid: z.boolean(),
  insured: z.boolean(),
  car_allocated: z.boolean(),
  ready: z.boolean(),
  cleared: z.boolean(),
  plate_stage: nullableString,
  rc_stage: nullableString,
  assigned_user_id: z.uuid().nullable(),
  assigned_user_name: nullableString,
  due_at: nullableString,
  next_followup_at: nullableString,
  attention: nullableString,
  close_reason: nullableString,
  created_at: z.string(),
  updated_at: z.string(),
  last_activity_at: nullableString,
});
export type RtoCaseRow = z.infer<typeof caseRowSchema>;

const casePageSchema = z.object({
  total: count,
  view_counts: z.record(z.string(), count),
  kpis: z.object({
    open: count,
    documents: count,
    ready: count,
    on_vahan: count,
    due_before_delivery: count,
    registered_month: count,
  }),
  is_lead: z.boolean(),
  can_manage: z.boolean(),
  viewer_id: z.uuid(),
  branches: z.array(branchSchema),
  offices: z.array(officeOptionSchema),
  rows: z.array(caseRowSchema),
});
export type RtoCasePage = z.infer<typeof casePageSchema>;

export type RtoCaseQuery = {
  view: RtoCaseView;
  branchId: string;
  officeId: string;
  registrationType: string;
  assignee: string;
  search: string;
  from: string;
  to: string;
  sort: RtoCaseSort;
  page: number;
  pageSize: 25 | 50 | 100;
};

export async function fetchRtoCases(query: RtoCaseQuery, signal?: AbortSignal) {
  const request = createClient().rpc('get_rto_case_page', {
    target_view: query.view,
    target_branch_id: query.branchId || null,
    target_office_id: query.officeId || null,
    target_registration_type: query.registrationType || null,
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
export type RtoDocumentStatus = (typeof documentStatuses)[number];

const documentSchema = z.object({
  id: z.uuid(),
  document_type: z.string(),
  doc_group: z.enum(docGroups),
  required: z.boolean(),
  auto_source: nullableString,
  note: nullableString,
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
export type RtoDocument = z.infer<typeof documentSchema>;

const paymentSchema = z.object({
  id: z.uuid(),
  fee_code: z.enum(feeCodes),
  name: z.string(),
  amount: z.coerce.number(),
  paid_on: z.string(),
  payment_mode: z.enum(paymentModes),
  reference: nullableString,
  receipt_file_id: z.uuid().nullable(),
  receipt_file_name: nullableString,
  created_by_name: nullableString,
  created_at: z.string(),
  voided_at: nullableString.optional(),
  void_reason: nullableString.optional(),
});
export type RtoPayment = z.infer<typeof paymentSchema>;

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
export type RtoEvent = z.infer<typeof eventSchema>;

const estimateSchema = z.object({
  lines: z.array(
    z.object({
      fee_code: z.string(),
      name: z.string(),
      amount: z.coerce.number(),
      percent: money.optional(),
    }),
  ),
  total: z.coerce.number(),
  state_code: nullableString,
});
export type RtoEstimate = z.infer<typeof estimateSchema>;

const carSchema = z
  .object({
    stock_unit_id: z.uuid().nullable(),
    vin: nullableString,
    chassis_number: nullableString,
    engine_number: nullableString,
    color: nullableString,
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
  branch_name: nullableString,
  assigned_user_id: z.uuid().nullable(),
  assigned_user_name: nullableString,
  claimed_at: nullableString,
  due_at: nullableString,
  next_followup_at: nullableString,
  followup_note: nullableString,
  notes: nullableString,
  created_at: z.string(),
  updated_at: z.string(),
  close_reason: nullableString,
  closed_at: nullableString,
  completed_at: nullableString,
  registration_type: z.enum(registrationTypes),
  buyer_type: z.enum(buyerTypes),
  buyer_name: nullableString,
  buyer_address: nullableString,
  invoice_value: money,
  fuel: nullableString,
  cleared: z.boolean(),
  blockers: z.array(z.string()),
  booking: z.object({
    id: z.uuid(),
    booking_number: z.string(),
    status: z.string(),
    total_value: money,
    expected_delivery_date: nullableString,
    lead_id: z.uuid().nullable(),
    created_at: z.string(),
    color: nullableString,
    consultant_id: z.uuid().nullable(),
    consultant_name: nullableString,
    vehicle: nullableString,
    delivery_status: nullableString,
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
  insurance: z
    .object({
      status: z.string(),
      policy_number: nullableString,
      insurer: nullableString,
      insured: z.boolean(),
    })
    .nullable(),
  loan: z.object({
    bank: nullableString,
    finance_status: nullableString,
    case_bank: nullableString,
  }),
  office: z
    .object({
      id: z.uuid(),
      code: z.string(),
      name: z.string(),
      state_code: z.string(),
      address: nullableString,
      contact_phone: nullableString,
    })
    .nullable(),
  choice: z.object({ number: nullableString, fee: money, valid_until: nullableString }),
  estimate: estimateSchema,
  money: z.object({
    estimated: money,
    paid: money,
    tax_paid_at: nullableString,
    quoted: money,
    difference: money,
  }),
  payments: z.array(paymentSchema),
  vahan: z.object({
    application_number: nullableString,
    submitted_at: nullableString,
    query_count: count,
    query_reason: nullableString,
    query_raised_at: nullableString,
    tr_number: nullableString,
    tr_issued_at: nullableString,
    tr_valid_until: nullableString,
    registration_number: nullableString,
    registered_at: nullableString,
  }),
  plate: z.object({
    stage: nullableString,
    vendor: nullableString,
    order_number: nullableString,
    ordered_at: nullableString,
    received_at: nullableString,
    fitted_at: nullableString,
    photo_file_id: z.uuid().nullable(),
    photo_file_name: nullableString,
    fitment_uploaded_at: nullableString,
  }),
  rc: z.object({
    stage: nullableString,
    dispatched_at: nullableString,
    tracking: nullableString,
    sent_direct: z.boolean(),
    received_at: nullableString,
    handed_at: nullableString,
    handed_to: nullableString,
    ack_file_id: z.uuid().nullable(),
    ack_file_name: nullableString,
  }),
  settings: z
    .object({
      tr_validity_days: count,
      choice_validity_days: count,
      vahan_alert_days: count,
      plate_alert_days: count,
    })
    .nullable(),
  documents: z.array(documentSchema),
  events: z.array(eventSchema),
  offices: z.array(officeOptionSchema),
  permissions: z.object({
    is_lead: z.boolean(),
    can_work: z.boolean(),
    can_take: z.boolean(),
    can_upload: z.boolean(),
    can_download: z.boolean(),
  }),
});
export type RtoCaseDetail = z.infer<typeof caseDetailSchema>;

export async function fetchRtoCase(caseId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_rto_case_detail', { target_case_id: caseId });
  return caseDetailSchema.parse(await readRpc(request, signal));
}

const assigneeSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  role: z.string(),
  open_cases: count,
});
export type RtoAssignee = z.infer<typeof assigneeSchema>;

export async function fetchRtoAssignees(branchId: string | null, signal?: AbortSignal) {
  const request = createClient().rpc('get_rto_assignees', { target_branch_id: branchId });
  return z.array(assigneeSchema).parse((await readRpc(request, signal)) ?? []);
}

// ------------------------------------------------------------------ plates and RC
const plateRcRowSchema = z.object({
  id: z.uuid(),
  version,
  status: z.string(),
  case_number: z.string(),
  booking_number: z.string(),
  customer_name: z.string(),
  customer_phone: nullableString,
  vehicle: nullableString,
  branch_name: nullableString,
  registration_number: nullableString,
  registered_at: nullableString,
  expected_delivery_date: nullableString,
  delivery_status: nullableString,
  plate_vendor: nullableString,
  plate_order_number: nullableString,
  plate_ordered_at: nullableString,
  plate_received_at: nullableString,
  plate_fitted_at: nullableString,
  plate_fitment_uploaded_at: nullableString,
  rc_dispatched_at: nullableString,
  rc_tracking: nullableString,
  rc_received_at: nullableString,
  days_waiting: count,
  assigned_user_id: z.uuid().nullable(),
  assigned_user_name: nullableString,
  can_work: z.boolean(),
});
export type PlateRcRow = z.infer<typeof plateRcRowSchema>;

const plateRcPageSchema = z.object({
  total: count,
  is_lead: z.boolean(),
  view_counts: z.record(z.string(), count),
  branches: z.array(branchSchema),
  rows: z.array(plateRcRowSchema),
});
export type PlateRcPage = z.infer<typeof plateRcPageSchema>;

export async function fetchPlateRcPage(
  query: { view: PlateRcView; branchId: string; search: string; page: number; pageSize: number },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_rto_plate_rc_page', {
    target_view: query.view,
    target_branch_id: query.branchId || null,
    target_search: query.search.trim() || null,
    page_number: query.page,
    page_size: query.pageSize,
  });
  return plateRcPageSchema.parse(await readRpc(request, signal));
}

// ------------------------------------------------------------------ offices, checklist, fees
const officeSchema = z.object({
  id: z.uuid(),
  state_code: z.string(),
  code: z.string(),
  name: z.string(),
  address: nullableString,
  contact_phone: nullableString,
  contact_email: nullableString,
  notes: nullableString,
  branch_ids: z.array(z.uuid()).nullable(),
  branch_names: nullableString,
  active: z.boolean(),
  version,
  open_cases: count,
  on_vahan: count,
  registered_30d: count,
  avg_days_to_number: money,
  queries_30d: count,
});
export type RtoOffice = z.infer<typeof officeSchema>;

const officesSchema = z.object({
  is_lead: z.boolean(),
  branches: z.array(branchSchema),
  rows: z.array(officeSchema),
});
export type RtoOffices = z.infer<typeof officesSchema>;

export async function fetchRtoOffices(includeInactive: boolean, signal?: AbortSignal) {
  const request = createClient().rpc('get_rto_offices', { include_inactive: includeInactive });
  return officesSchema.parse(await readRpc(request, signal));
}

const feeRateSchema = z.object({
  id: z.uuid(),
  fee_code: z.enum(feeCodes),
  name: z.string(),
  state_code: nullableString,
  fuel: nullableString,
  price_from: money,
  price_to: money,
  percent: money,
  amount: money,
  sort_order: z.coerce.number().int(),
  active: z.boolean(),
  version,
});
export type RtoFeeRate = z.infer<typeof feeRateSchema>;

const documentTypeSchema = z.object({
  id: z.uuid(),
  doc_group: z.enum(docGroups),
  name: z.string(),
  required: z.boolean(),
  sort_order: z.coerce.number().int(),
  active: z.boolean(),
  auto_source: nullableString,
  version,
});
export type RtoDocumentType = z.infer<typeof documentTypeSchema>;

const settingsSchema = z.object({
  is_lead: z.boolean(),
  settings: z.object({
    version,
    tr_validity_days: count,
    choice_validity_days: count,
    vahan_alert_days: count,
    plate_alert_days: count,
  }),
  fee_rates: z.array(feeRateSchema),
  document_types: z.array(documentTypeSchema),
});
export type RtoSettings = z.infer<typeof settingsSchema>;

export async function fetchRtoSettings(signal?: AbortSignal) {
  const request = createClient().rpc('get_rto_settings');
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
    needs_action: count,
    documents: count,
    ready: count,
    on_vahan: count,
    on_vahan_late: count,
    queries: count,
    temporary: count,
    tr_expiring: count,
    due_before_delivery: count,
    registered_count: count,
    plates_to_fit: count,
    fitment_to_upload: count,
    rc_to_hand: count,
    avg_days_on_vahan: money,
    avg_days_to_number: money,
  }),
  attention: z.array(
    z.object({
      id: z.uuid(),
      case_number: z.string(),
      customer_name: z.string(),
      status: z.enum(caseStatuses),
      reason: z.string(),
      expected_delivery_date: nullableString,
      assigned_user_name: nullableString,
      sort: z.string(),
    }),
  ),
  funnel: z.array(z.object({ stage: z.string(), value: count })),
  status_counts: z.record(z.string(), count),
  offices: z.array(z.object({ office: z.string(), registered: count, avg_days: money })),
  daily: z.array(z.object({ day: z.string(), opened: count, submitted: count, registered: count })),
  team: z
    .array(
      z.object({
        user_id: z.uuid(),
        name: z.string(),
        open: count,
        needs_action: count,
        registered: count,
      }),
    )
    .nullable()
    .optional(),
  money: z
    .object({
      cases: count,
      collected: z.coerce.number(),
      paid: z.coerce.number(),
      difference: z.coerce.number(),
      short_cases: count,
    })
    .nullable()
    .optional(),
});
export type RtoDashboard = z.infer<typeof dashboardSchema>;

export async function fetchRtoDashboard(
  query: { from: string; to: string; branchId: string },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_rto_dashboard', {
    target_from_date: query.from || null,
    target_to_date: query.to || null,
    target_branch_id: query.branchId || null,
    target_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata',
  });
  return dashboardSchema.parse(await readRpc(request, signal));
}

// ------------------------------------------------------------------ performance
const performanceSchema = z.object({
  period: z.object({ from: z.string(), to: z.string() }),
  person: z.object({ id: z.uuid(), name: nullableString }),
  is_lead: z.boolean(),
  kpis: z.object({
    open_now: count,
    taken: count,
    submitted: count,
    queries: count,
    temporary: count,
    registered: count,
    plates_fitted: count,
    fitments_uploaded: count,
    rc_handed: count,
    completed: count,
    avg_days_booking_to_number: money,
    avg_days_submit_to_number: money,
    queries_per_submission: money,
  }),
  daily: z.array(z.object({ day: z.string(), submitted: count, registered: count, handed: count })),
  offices: z.array(z.object({ office: z.string(), registered: count, avg_days: money })),
  people: z
    .array(
      z.object({
        user_id: z.uuid(),
        name: z.string(),
        open_now: count,
        submitted: count,
        registered: count,
        queries: count,
        rc_handed: count,
      }),
    )
    .nullable(),
});
export type RtoPerformance = z.infer<typeof performanceSchema>;

export async function fetchRtoPerformance(
  query: { from: string; to: string; userId: string },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_rto_performance', {
    target_from_date: query.from || null,
    target_to_date: query.to || null,
    target_user_id: query.userId || null,
    target_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata',
  });
  return performanceSchema.parse(await readRpc(request, signal));
}

// ------------------------------------------------------------------ Sales side
const bookingRtoSchema = z.array(
  z.object({
    id: z.uuid(),
    branch_id: z.uuid(),
    case_number: z.string(),
    booking_id: z.uuid(),
    booking_number: z.string(),
    status: z.enum(caseStatuses),
    cleared: z.boolean(),
    registration_type: z.enum(registrationTypes),
    assigned_user_name: nullableString,
    office: nullableString,
    application_number: nullableString,
    submitted_at: nullableString,
    query_reason: nullableString,
    tr_number: nullableString,
    tr_valid_until: nullableString,
    registration_number: nullableString,
    registered_at: nullableString,
    plate_stage: nullableString,
    rc_stage: nullableString,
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
        auto_source: nullableString,
        reject_reason: nullableString,
      }),
    ),
  }),
);
export type BookingRto = z.infer<typeof bookingRtoSchema>[number];

export async function fetchBookingRto(
  input: { bookingId?: string; customerId?: string },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_booking_rto', {
    target_booking_id: input.bookingId ?? null,
    target_customer_id: input.customerId ?? null,
  });
  return bookingRtoSchema.parse((await readRpc(request, signal)) ?? []);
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

export function updateRtoCaseWork(input: {
  caseId: string;
  version: number;
  action: CaseWorkAction;
  note?: string | null;
  assignee?: string | null;
  followupAt?: string | null;
  priority?: string | null;
}) {
  return call(
    'update_rto_case_work',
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

export function assignRtoCases(input: { caseIds: string[]; assignee: string; note?: string }) {
  return call(
    'assign_rto_cases',
    {
      target_case_ids: input.caseIds,
      target_assignee: input.assignee,
      target_note: input.note ?? null,
    },
    z.object({ assigned: count, skipped: count }),
  );
}

export type CaseDetailsPatch = Partial<{
  registration_type: RegistrationType;
  buyer_type: RtoBuyerType;
  buyer_name: string | null;
  buyer_address: string | null;
  rto_office_id: string | null;
  invoice_value: number | null;
  fuel: string | null;
  hypothecation_bank: string | null;
  choice_number: string | null;
  choice_fee: number | null;
  choice_valid_until: string | null;
  notes: string | null;
}>;

export function updateRtoCaseDetails(input: {
  caseId: string;
  version: number;
  details: CaseDetailsPatch;
}) {
  return call(
    'update_rto_case_details',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_details: Object.fromEntries(
        Object.entries(input.details).map(([key, value]) => [key, value ?? '']),
      ),
    },
    caseResult,
  );
}

export type DocumentAction =
  'ATTACH' | 'SEEN_OFFLINE' | 'VERIFY' | 'REJECT' | 'RESET' | 'WAIVE' | 'REQUIRE';

export function setRtoDocument(input: {
  documentId: string;
  version: number;
  action: DocumentAction;
  fileId?: string | null;
  reason?: string | null;
}) {
  return call(
    'set_rto_document',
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

export function addRtoDocument(input: { caseId: string; name: string; required: boolean }) {
  return call(
    'add_rto_document',
    { target_case_id: input.caseId, target_name: input.name, target_required: input.required },
    z.object({ id: z.uuid() }),
  );
}

export type PaymentLine = { fee_code: FeeCode; name?: string; amount: number };

export function addRtoPayment(input: {
  caseId: string;
  version: number;
  lines: PaymentLine[];
  paidOn: string;
  mode: RtoPaymentMode;
  reference: string;
  receiptFileId?: string | null;
}) {
  return call(
    'save_rto_payment',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_action: 'ADD',
      target_payment: {
        lines: input.lines,
        paid_on: input.paidOn,
        payment_mode: input.mode,
        reference: input.reference,
        receipt_file_id: input.receiptFileId ?? '',
      },
    },
    caseResult,
  );
}

export function voidRtoPayment(input: {
  caseId: string;
  version: number;
  paymentId: string;
  reason: string;
}) {
  return call(
    'save_rto_payment',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_action: 'VOID',
      target_payment: { payment_id: input.paymentId, reason: input.reason },
    },
    caseResult,
  );
}

export type VahanAction =
  'SUBMIT' | 'QUERY' | 'RESUBMIT' | 'TEMPORARY' | 'REGISTER' | 'TR_HANDED' | 'CORRECT';

export function rtoVahanStep(input: {
  caseId: string;
  version: number;
  action: VahanAction;
  data: Record<string, string | null>;
}) {
  return call(
    'rto_vahan_step',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_action: input.action,
      target_data: input.data,
    },
    caseResult,
  );
}

export type PlateRcAction =
  | 'PLATE_ORDERED'
  | 'PLATE_RECEIVED'
  | 'PLATE_FITTED'
  | 'FITMENT_UPLOADED'
  | 'RC_DISPATCHED'
  | 'RC_RECEIVED'
  | 'RC_HANDED';

export const plateRcActionLabels: Record<PlateRcAction, string> = {
  PLATE_ORDERED: 'Plate ordered',
  PLATE_RECEIVED: 'Plate received',
  PLATE_FITTED: 'Plate fitted',
  FITMENT_UPLOADED: 'Fitment uploaded on Vahan',
  RC_DISPATCHED: 'RC posted by RTO',
  RC_RECEIVED: 'RC received at showroom',
  RC_HANDED: 'RC handed over',
};

export function updateRtoPlateRc(input: {
  caseIds: string[];
  action: PlateRcAction;
  data: Record<string, string | boolean | null>;
  version?: number;
}) {
  return call(
    'update_rto_plate_rc',
    {
      target_case_ids: input.caseIds,
      target_action: input.action,
      target_data: input.data,
      expected_version: input.version ?? null,
    },
    z.object({ done: count, skipped: count, completed: count }).passthrough(),
  );
}

export function closeRtoCase(input: { caseId: string; version: number; reason: string }) {
  return call(
    'close_rto_case',
    { target_case_id: input.caseId, expected_version: input.version, target_reason: input.reason },
    caseResult,
  );
}

export type CustomerMessageKind = 'DOCUMENTS' | 'NUMBER' | 'RC_READY';
export type CustomerMessageChannel = 'WHATSAPP' | 'SMS' | 'EMAIL' | 'CALL' | 'OTHER';

export function logRtoCustomerMessage(input: {
  caseId: string;
  kind: CustomerMessageKind;
  channel: CustomerMessageChannel;
  mode: 'MANUAL' | 'PREVIEW';
  note?: string;
}) {
  return call(
    'log_rto_customer_message',
    {
      target_case_id: input.caseId,
      target_kind: input.kind,
      target_channel: input.channel,
      target_mode: input.mode,
      target_note: input.note ?? null,
    },
    z.object({ message: z.string() }).passthrough(),
  );
}

export type OfficeInput = {
  state_code: string;
  code: string;
  name: string;
  address: string;
  contact_phone: string;
  contact_email: string;
  notes: string;
  branch_ids: string[];
  active: boolean;
};

export function saveRtoOffice(input: {
  officeId: string | null;
  version: number | null;
  office: OfficeInput;
}) {
  return call(
    'save_rto_office',
    {
      target_office_id: input.officeId,
      expected_version: input.version,
      target_office: input.office,
    },
    z.object({ id: z.uuid() }),
  );
}

export function saveRtoDocumentType(input: {
  typeId: string | null;
  version: number | null;
  docGroup: RtoDocGroup;
  name: string;
  required: boolean;
  sortOrder: number;
  active: boolean;
}) {
  return call(
    'save_rto_document_type',
    {
      target_type_id: input.typeId,
      expected_version: input.version,
      target_doc_group: input.docGroup,
      target_name: input.name,
      target_required: input.required,
      target_sort_order: input.sortOrder,
      target_active: input.active,
    },
    z.object({ id: z.uuid() }),
  );
}

export type FeeRateInput = {
  fee_code: FeeCode;
  name: string;
  state_code: string;
  fuel: string;
  price_from: string;
  price_to: string;
  percent: string;
  amount: string;
  sort_order: string;
  active: boolean;
};

export function saveRtoFeeRate(input: {
  rateId: string | null;
  version: number | null;
  rate: FeeRateInput;
}) {
  return call(
    'save_rto_fee_rate',
    { target_rate_id: input.rateId, expected_version: input.version, target_rate: input.rate },
    z.object({ id: z.uuid() }),
  );
}

export function saveRtoSettings(input: {
  version: number;
  settings: Partial<
    Record<
      'tr_validity_days' | 'choice_validity_days' | 'vahan_alert_days' | 'plate_alert_days',
      number
    >
  >;
}) {
  return call(
    'save_rto_settings',
    { expected_version: input.version, target_settings: input.settings },
    z.object({ version: z.coerce.number() }),
  );
}

// ------------------------------------------------------------------ errors and formatting
const rtoErrors: Record<string, string> = {
  RTO_PERMISSION_REQUIRED: 'Your role cannot use the RTO desk.',
  RTO_CASE_NOT_FOUND: 'This case is gone or outside your branches.',
  RTO_CASE_VERSION_CONFLICT: 'Someone changed this case a moment ago. It has been refreshed.',
  RTO_CASE_NOT_YOURS: 'Take the case first, or ask the RTO Manager to give it to you.',
  RTO_CASE_ALREADY_TAKEN: 'Someone else took this case a moment ago.',
  RTO_LEAD_REQUIRED: 'Only the RTO Manager can do this.',
  RTO_CASE_CLOSED: 'The case is cancelled. The RTO Manager can reopen it.',
  RTO_CASE_COMPLETED: 'The case is complete: number allotted, plate fitted and RC handed over.',
  RTO_CASE_NOT_CLOSED: 'Only a cancelled case can be reopened.',
  RTO_ASSIGNEE_INVALID: 'That person does not work RTO in this branch.',
  RTO_REASON_REQUIRED: 'Give a reason (at least a few words).',
  RTO_NOTE_REQUIRED: 'Write the note first.',
  INVALID_RTO_FOLLOWUP: 'Pick a follow-up within the next 180 days.',
  INVALID_RTO_ACTION: 'That action is not allowed here.',
  INVALID_RTO_DETAILS: 'Check the details: registration type, invoice value and dates.',
  RTO_APPLICATION_LOCKED:
    'The application is on Vahan; buyer, office and type change only when the RTO raises a query.',
  RTO_OFFICE_INVALID: 'Pick an active RTO office from the list.',
  RTO_FILE_INVALID: 'Upload the file to this case first.',
  RTO_DOCUMENT_UPLOAD_DENIED: 'You cannot add files to this case.',
  RTO_DOCUMENT_NOT_FOUND: 'That document is gone. Refresh the case.',
  RTO_DOCUMENT_VERSION_CONFLICT: 'This document was changed a moment ago. It has been refreshed.',
  RTO_DOCUMENT_NOT_RECEIVED: 'Only a received file can be verified.',
  RTO_DOCUMENT_EXISTS: 'That document is already on the checklist.',
  INVALID_RTO_DOCUMENT: 'Give the document a name (2–120 characters).',
  INVALID_RTO_DOCUMENT_ACTION: 'That document action is not allowed.',
  INVALID_RTO_PAYMENT: 'Check the fees: amounts above zero and a date in the last year.',
  RTO_PAYMENT_LOCKED: 'Fees cannot change once the car is registered or the case is closed.',
  RTO_PAYMENT_NOT_FOUND: 'That fee line is gone. Refresh the case.',
  INVALID_RTO_DATE: 'Check the date: not in the future, and recent.',
  RTO_STEP_NOT_ALLOWED: 'That step does not fit where the case is now.',
  RTO_APPLICATION_NUMBER_REQUIRED: 'Enter the Vahan application number.',
  RTO_CAR_NOT_ALLOCATED: 'No car yet: Inventory has to allocate one (chassis and engine number).',
  RTO_NEEDS_INSURANCE:
    'The car is not insured yet. The Insurance desk has to issue or check a policy.',
  RTO_DOCUMENTS_INCOMPLETE: 'Some required papers are missing or rejected.',
  RTO_TAX_NOT_PAID: 'Record the road tax paid first (Tax & fees).',
  RTO_OFFICE_REQUIRED: 'Choose the RTO office first.',
  RTO_TR_NUMBER_REQUIRED: 'Enter the temporary registration number.',
  RTO_REGISTRATION_NUMBER_INVALID:
    'That does not look like a registration number (e.g. KA03MX1234 or 26BH1234AA).',
  RTO_REGISTRATION_NUMBER_TAKEN: 'That number is already on another car.',
  RTO_NOT_REGISTERED: 'The car has no number yet.',
  RTO_RC_NOT_RECEIVED: 'The RC card has not reached the showroom yet.',
  INVALID_RTO_MESSAGE: 'Pick how it was sent.',
  INVALID_RTO_OFFICE: 'Give the office a state (e.g. KA), a code like KA-03 and a name.',
  RTO_OFFICE_EXISTS: 'An office with this code already exists.',
  RTO_OFFICE_NOT_FOUND: 'That office is gone. Refresh the list.',
  RTO_OFFICE_VERSION_CONFLICT: 'This office was changed a moment ago. It has been refreshed.',
  RTO_DOCUMENT_TYPE_NOT_FOUND: 'That checklist item is gone. Refresh the list.',
  RTO_DOCUMENT_TYPE_VERSION_CONFLICT:
    'This checklist item was changed a moment ago. It has been refreshed.',
  INVALID_RTO_FEE_RATE:
    'Check the rate: road tax needs a percent, other fees an amount; prices from ≤ to.',
  RTO_FEE_RATE_NOT_FOUND: 'That rate is gone. Refresh the list.',
  RTO_FEE_RATE_VERSION_CONFLICT: 'This rate was changed a moment ago. It has been refreshed.',
  RTO_SETTINGS_VERSION_CONFLICT:
    'The settings were changed a moment ago. They have been refreshed.',
  INVALID_RTO_SETTINGS: 'Days must be within the allowed range.',
  INVALID_RTO_QUERY: 'That filter is not valid.',
  INVALID_RTO_PERIOD: 'Pick a period of up to 400 days.',
  BRANCH_ACCESS_REQUIRED: 'That branch is outside your access.',
  DOCUMENT_UPLOAD_PRESIGN_FAILED:
    'The file could not be uploaded. Check its type (PDF or image) and size.',
  DOCUMENT_UPLOAD_TRANSFER_FAILED: 'The upload was interrupted. Try again.',
  DOCUMENT_UPLOAD_FINALIZE_FAILED: 'The upload could not be confirmed. Try again.',
};

export function rtoErrorText(error: unknown) {
  const message = (error as { message?: string } | null)?.message ?? '';
  return rtoErrors[message] ?? 'That did not work. Refresh and try again.';
}

export function isRtoConflict(error: unknown) {
  const message = (error as { message?: string } | null)?.message ?? '';
  return message.endsWith('VERSION_CONFLICT') || message === 'RTO_CASE_ALREADY_TAKEN';
}

export { rupees } from '@/features/insurance/insurance-api';
