import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { readRpc } from '@/lib/supabase/read-rpc';

// The Delivery desk (owner plan 2026-12-16, docs/delivery/README.md): reads and writes go through
// the delivery RPCs only. A case opens at booking; "Ready" needs every readiness line green (car,
// loan, insurance, registration, payment, accessories, PDI, preparation, documents); the Delivery
// Manager alone can override payment. Slots are bay + time, never double booked.

const count = z.coerce.number().int().nonnegative();
const money = z.coerce.number().nullable();
const nullableString = z.string().nullable();
const version = z.coerce.number().int().positive();

export const caseStatuses = ['WAITING', 'PREPARING', 'READY', 'DELIVERED', 'CANCELLED'] as const;
export type DeliveryCaseStatus = (typeof caseStatuses)[number];
export const caseStatusLabels: Record<DeliveryCaseStatus, string> = {
  WAITING: 'Waiting for car',
  PREPARING: 'Preparing',
  READY: 'Ready',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};
export const caseStatusVariant: Record<
  DeliveryCaseStatus,
  'warning' | 'info' | 'success' | 'secondary' | 'teal'
> = {
  WAITING: 'warning',
  PREPARING: 'info',
  READY: 'teal',
  DELIVERED: 'success',
  CANCELLED: 'secondary',
};

export const caseViews = [
  'MINE',
  'UNASSIGNED',
  'ATTENTION',
  'WAITING',
  'PREPARING',
  'READY',
  'SLOTTED',
  'TODAY',
  'DELIVERED',
  'CLOSED',
  'ALL',
] as const;
export type DeliveryCaseView = (typeof caseViews)[number] | 'OPEN';
export const caseViewLabels: Record<(typeof caseViews)[number], string> = {
  MINE: 'My cases',
  UNASSIGNED: 'Not taken',
  ATTENTION: 'Needs action',
  WAITING: 'Waiting',
  PREPARING: 'Preparing',
  READY: 'Ready',
  SLOTTED: 'Slot booked',
  TODAY: 'Today',
  DELIVERED: 'Delivered',
  CLOSED: 'Closed',
  ALL: 'All',
};

export const caseSorts = [
  'action:asc',
  'slot:asc',
  'promised:asc',
  'updated:desc',
  'created:desc',
  'delivered:desc',
] as const;
export type DeliveryCaseSort = (typeof caseSorts)[number];
export const caseSortLabels: Record<DeliveryCaseSort, string> = {
  'action:asc': 'Needs action first',
  'slot:asc': 'Slot, soonest',
  'promised:asc': 'Promised date, soonest',
  'updated:desc': 'Recently updated',
  'created:desc': 'Newest bookings',
  'delivered:desc': 'Recently delivered',
};

export const readinessKeys = [
  'CAR',
  'FINANCE',
  'INSURANCE',
  'REGISTRATION',
  'PAYMENT',
  'ACCESSORIES',
  'PDI',
  'PREPARATION',
  'DOCUMENTS',
] as const;
export type ReadinessKey = (typeof readinessKeys)[number];
export const readinessShort: Record<ReadinessKey, string> = {
  CAR: 'Car',
  FINANCE: 'Loan',
  INSURANCE: 'Insurance',
  REGISTRATION: 'Number',
  PAYMENT: 'Payment',
  ACCESSORIES: 'Accessories',
  PDI: 'PDI',
  PREPARATION: 'Preparation',
  DOCUMENTS: 'Documents',
};

export const fuelLevels = ['RESERVE', 'QUARTER', 'HALF', 'THREE_QUARTER', 'FULL'] as const;
export type FuelLevel = (typeof fuelLevels)[number];
export const fuelLevelLabels: Record<FuelLevel, string> = {
  RESERVE: 'Reserve',
  QUARTER: '¼ tank',
  HALF: '½ tank',
  THREE_QUARTER: '¾ tank',
  FULL: 'Full',
};

export const informChannels = ['CALL', 'WHATSAPP', 'SMS', 'EMAIL', 'IN_PERSON'] as const;
export type InformChannel = (typeof informChannels)[number];
export const informChannelLabels: Record<InformChannel, string> = {
  CALL: 'Phone call',
  WHATSAPP: 'WhatsApp (from my phone)',
  SMS: 'SMS',
  EMAIL: 'Email',
  IN_PERSON: 'In person',
};

export const pdiStatuses = ['PENDING', 'PASSED', 'FAILED', 'RECTIFIED', 'NOT_APPLICABLE'] as const;
export type PdiPointStatus = (typeof pdiStatuses)[number];
export const pdiStatusLabels: Record<PdiPointStatus, string> = {
  PENDING: 'Not checked',
  PASSED: 'OK',
  FAILED: 'Defect',
  RECTIFIED: 'Fixed',
  NOT_APPLICABLE: 'Not on this car',
};
export const pdiCategoryLabels: Record<string, string> = {
  EXTERIOR: 'Exterior',
  INTERIOR: 'Interior',
  MECHANICAL: 'Mechanical',
  ELECTRICAL: 'Electrical',
  WHEELS_TYRES: 'Wheels & tyres',
};

// The documents a customer takes home; the first three are required to hand over.
export const handoverDocuments = [
  'INVOICE',
  'INSURANCE_POLICY',
  'RC_OR_TR',
  'FORM_22',
  'WARRANTY_BOOK',
  'OWNERS_MANUAL',
  'ACCESSORIES_INVOICE',
  'EW_RSA',
  'FASTAG',
  'SECOND_KEY',
] as const;
export const requiredHandoverDocuments = ['INVOICE', 'INSURANCE_POLICY', 'RC_OR_TR'] as const;
export const handoverDocumentLabels: Record<(typeof handoverDocuments)[number], string> = {
  INVOICE: 'Tax invoice',
  INSURANCE_POLICY: 'Insurance policy',
  RC_OR_TR: 'RC or temporary registration',
  FORM_22: 'Form 22 (roadworthiness)',
  WARRANTY_BOOK: 'Warranty & service book',
  OWNERS_MANUAL: "Owner's manual",
  ACCESSORIES_INVOICE: 'Accessories invoice',
  EW_RSA: 'Extended warranty / RSA certificate',
  FASTAG: 'FASTag',
  SECOND_KEY: 'Second key',
};

const branchSchema = z.object({ id: z.uuid(), name: z.string() });
export type DeliveryBranch = z.infer<typeof branchSchema>;
const bayOptionSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  branch_id: z.uuid().optional(),
});
export type DeliveryBayOption = z.infer<typeof bayOptionSchema>;

const readinessLineSchema = z.object({
  key: z.enum(readinessKeys),
  ok: z.boolean(),
  label: z.string(),
  detail: nullableString.optional(),
  department: nullableString.optional(),
});
export type ReadinessLine = z.infer<typeof readinessLineSchema>;

const paymentSchema = z.object({
  payable: money,
  paid: money,
  balance: money,
  do_pending: money,
  /** An accepted exchange whose old car is not in yet: its net credit, counted like a DO. */
  exchange_pending: money.optional().default(0),
  due_now: money,
  covered: z.boolean(),
  overridden: z.boolean(),
  override_at: nullableString,
  override_reason: nullableString,
});
export type DeliveryPayment = z.infer<typeof paymentSchema>;

const rowReadinessSchema = z.object({
  ready: z.boolean(),
  lines: z.array(readinessLineSchema),
  blocked_by: z.array(z.string()),
});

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
  customer_id: z.uuid(),
  customer_name: z.string(),
  customer_phone: nullableString,
  consultant_name: nullableString,
  vehicle: nullableString,
  color: nullableString,
  chassis_number: nullableString,
  registration_number: nullableString,
  promised_date: nullableString,
  readiness: rowReadinessSchema.nullable(),
  slot_id: z.uuid().nullable(),
  slot_start: nullableString,
  slot_end: nullableString,
  bay_id: z.uuid().nullable(),
  bay_name: nullableString,
  customer_informed: z.boolean(),
  payment_overridden: z.boolean(),
  ready_at: nullableString,
  delivered_at: nullableString,
  gate_pass_number: nullableString,
  assigned_user_id: z.uuid().nullable(),
  assigned_user_name: nullableString,
  next_followup_at: nullableString,
  attention: nullableString,
  close_reason: nullableString,
  created_at: z.string(),
  updated_at: z.string(),
  last_activity_at: nullableString,
});
export type DeliveryCaseRow = z.infer<typeof caseRowSchema>;

const casePageSchema = z.object({
  total: count,
  view_counts: z.record(z.string(), count),
  kpis: z.object({
    open: count,
    today: count,
    ready: count,
    ready_no_slot: count,
    blocked: count,
    overdue: count,
    delivered_month: count,
  }),
  is_lead: z.boolean(),
  can_manage: z.boolean(),
  viewer_id: z.uuid(),
  branches: z.array(branchSchema),
  bays: z.array(bayOptionSchema),
  rows: z.array(caseRowSchema),
});
export type DeliveryCasePage = z.infer<typeof casePageSchema>;

export type DeliveryCaseQuery = {
  view: DeliveryCaseView;
  branchId: string;
  bayId: string;
  assignee: string;
  blocker: string;
  search: string;
  from: string;
  to: string;
  sort: DeliveryCaseSort;
  page: number;
  pageSize: 25 | 50 | 100;
};

export async function fetchDeliveryCases(query: DeliveryCaseQuery, signal?: AbortSignal) {
  const request = createClient().rpc('get_delivery_case_page', {
    target_view: query.view,
    target_branch_id: query.branchId || null,
    target_bay_id: query.bayId || null,
    target_assignee: query.assignee || null,
    target_blocker: query.blocker || null,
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
const checklistItemSchema = z.object({
  id: z.uuid(),
  // PREPARATION or DOCUMENTS; a car delivered before 2026-12-17 keeps its old lines (VEHICLE,
  // CUSTOMER, HANDOVER, ...) as history, and the tabs show only the two current lists.
  category: z.string(),
  code: nullableString,
  label: z.string(),
  optional: z.boolean(),
  completed: z.boolean(),
  not_applicable: z.boolean(),
  completed_at: nullableString,
  completed_by_name: nullableString,
  version: z.coerce.number().int(),
});
export type DeliveryChecklistItem = z.infer<typeof checklistItemSchema>;

const pdiPointSchema = z.object({
  id: z.uuid(),
  category: z.string(),
  item_name: z.string(),
  status: z.enum(pdiStatuses),
  defect_notes: nullableString,
});
export type PdiPoint = z.infer<typeof pdiPointSchema>;

const pdiSchema = z.object({
  id: z.uuid(),
  status: z.string(),
  technician_name: nullableString,
  notes: nullableString,
  completed_at: nullableString,
  completed_by_name: nullableString,
  items: z.array(pdiPointSchema),
});
export type DeliveryPdi = z.infer<typeof pdiSchema>;

const slotSchema = z.object({
  id: z.uuid(),
  bay_id: z.uuid(),
  bay_name: z.string(),
  starts_at: z.string(),
  ends_at: z.string(),
  note: nullableString,
  customer_informed_at: nullableString,
  informed_channel: nullableString,
  informed_by_name: nullableString,
});
export type DeliverySlot = z.infer<typeof slotSchema>;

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
export type DeliveryEvent = z.infer<typeof eventSchema>;

const caseDetailSchema = z.object({
  id: z.uuid(),
  organization_id: z.uuid(),
  branch_id: z.uuid(),
  branch_name: nullableString,
  case_number: z.string(),
  status: z.enum(caseStatuses),
  version,
  priority: z.string(),
  notes: nullableString,
  promised_date: nullableString,
  claimed_at: nullableString,
  ready_at: nullableString,
  closed_at: nullableString,
  close_reason: nullableString,
  next_followup_at: nullableString,
  followup_note: nullableString,
  assigned_user_id: z.uuid().nullable(),
  assigned_user_name: nullableString,
  created_at: z.string(),
  updated_at: z.string(),
  booking: z.object({
    id: z.uuid(),
    booking_number: z.string(),
    status: z.string(),
    lead_id: z.uuid().nullable(),
    vehicle: nullableString,
    color: nullableString,
    total_value: money,
    finance_required: z.boolean().nullable(),
    expected_delivery_date: nullableString,
    created_at: z.string(),
    consultant_id: z.uuid().nullable(),
    consultant_name: nullableString,
    consultant_phone: nullableString,
  }),
  customer: z.object({
    id: z.uuid(),
    name: z.string(),
    phone: nullableString,
    email: nullableString,
  }),
  car: z
    .object({
      stock_unit_id: z.uuid().nullable(),
      chassis_number: nullableString,
      vin: nullableString,
      engine_number: nullableString,
      color: nullableString,
    })
    .nullable(),
  registration: z
    .object({
      status: z.string(),
      registration_number: nullableString,
      tr_number: nullableString,
      tr_valid_until: nullableString,
    })
    .nullable(),
  payment: paymentSchema,
  readiness: z.object({
    ready: z.boolean(),
    lines: z.array(readinessLineSchema),
    blocked_by: z.array(z.string()),
    exchange_to_collect: z.boolean(),
    exchange_value: money,
  }),
  accessories: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      status: z.string(),
      quantity: z.coerce.number(),
      fitted_at: nullableString,
    }),
  ),
  checklist: z.array(checklistItemSchema),
  pdi: pdiSchema.nullable(),
  slot: slotSchema.nullable(),
  slot_history: z.array(
    z.object({
      id: z.uuid(),
      bay_name: z.string(),
      starts_at: z.string(),
      status: z.string(),
      close_reason: nullableString,
      closed_at: nullableString,
    }),
  ),
  handover: z.object({
    delivered_at: nullableString,
    delivered_by_name: nullableString,
    odometer_km: z.coerce.number().nullable(),
    fuel_level: nullableString,
    keys_handed: z.coerce.number().nullable(),
    walkaround_done: z.boolean(),
    app_setup_done: z.boolean(),
    first_service_due: nullableString,
    received_by_name: nullableString,
    handed_documents: z.array(z.string()).nullable(),
    gate_pass_number: nullableString,
    signature_file_id: z.uuid().nullable(),
    signature_file_name: nullableString,
    photos: z.array(z.object({ id: z.uuid(), name: nullableString, mime_type: nullableString })),
  }),
  feedback: z
    .object({ id: z.uuid(), status: z.string(), rating: z.coerce.number().nullable() })
    .nullable(),
  events: z.array(eventSchema),
  bays: z.array(bayOptionSchema),
  settings: z.object({
    slot_minutes: count,
    day_start: z.string(),
    day_end: z.string(),
    days_ahead: count,
  }),
  permissions: z.object({
    is_lead: z.boolean(),
    can_work: z.boolean(),
    can_take: z.boolean(),
    can_upload: z.boolean(),
    can_download: z.boolean(),
  }),
});
export type DeliveryCaseDetail = z.infer<typeof caseDetailSchema>;

export async function fetchDeliveryCase(caseId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_delivery_case_detail', { target_case_id: caseId });
  return caseDetailSchema.parse(await readRpc(request, signal));
}

const assigneeSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  role: nullableString,
  open_cases: count,
});
export type DeliveryAssignee = z.infer<typeof assigneeSchema>;

export async function fetchDeliveryAssignees(branchId: string | null, signal?: AbortSignal) {
  const request = createClient().rpc('get_delivery_assignees', { target_branch_id: branchId });
  return z.array(assigneeSchema).parse((await readRpc(request, signal)) ?? []);
}

// ------------------------------------------------------------------ planner
const settingsSchema = z.object({
  slot_minutes: count,
  day_start: z.string(),
  day_end: z.string(),
  days_ahead: count,
});
export type DeliverySettingsValues = z.infer<typeof settingsSchema>;

const plannerSlotSchema = z.object({
  id: z.uuid(),
  bay_id: z.uuid(),
  case_id: z.uuid(),
  case_version: version,
  starts_at: z.string(),
  ends_at: z.string(),
  status: z.enum(['BOOKED', 'USED']),
  case_status: z.enum(caseStatuses),
  customer_name: z.string(),
  booking_number: z.string(),
  vehicle: nullableString,
  assigned_user_name: nullableString,
  ready: z.boolean(),
  customer_informed: z.boolean(),
});
export type PlannerSlot = z.infer<typeof plannerSlotSchema>;

const plannerSchema = z.object({
  branch_id: z.uuid().nullable(),
  from_date: z.string(),
  days: count,
  is_lead: z.boolean(),
  can_manage: z.boolean(),
  branches: z.array(branchSchema),
  settings: settingsSchema.nullable(),
  bays: z.array(bayOptionSchema),
  slots: z.array(plannerSlotSchema),
  unslotted: z.array(
    z.object({
      case_id: z.uuid(),
      version,
      status: z.enum(caseStatuses),
      customer_name: z.string(),
      booking_number: z.string(),
      vehicle: nullableString,
      promised_date: nullableString,
      assigned_user_name: nullableString,
      sort: z.string().optional(),
    }),
  ),
});
export type DeliveryPlanner = z.infer<typeof plannerSchema>;

export async function fetchDeliveryPlanner(
  input: { branchId: string; fromDate: string; days: 1 | 7 },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_delivery_planner', {
    target_branch_id: input.branchId || null,
    target_from_date: input.fromDate,
    target_days: input.days,
    target_timezone: browserTimezone(),
  });
  return plannerSchema.parse(await readRpc(request, signal));
}

const settingsPageSchema = z.object({
  is_lead: z.boolean(),
  settings: settingsSchema.extend({ version }),
  branches: z.array(
    branchSchema.extend({
      bays: z.array(
        z.object({
          id: z.uuid(),
          name: z.string(),
          active: z.boolean(),
          sort_order: z.coerce.number().int(),
          version,
          upcoming: count,
        }),
      ),
    }),
  ),
});
export type DeliverySettingsPage = z.infer<typeof settingsPageSchema>;

export async function fetchDeliverySettings(signal?: AbortSignal) {
  const request = createClient().rpc('get_delivery_settings');
  return settingsPageSchema.parse(await readRpc(request, signal));
}

// ------------------------------------------------------------------ dashboard and performance
const dashboardSchema = z.object({
  period: z.object({ from: z.string(), to: z.string() }),
  is_lead: z.boolean(),
  branches: z.array(branchSchema),
  kpis: z.object({
    open: count,
    mine_open: count,
    unassigned: count,
    today: count,
    today_delivered: count,
    tomorrow: count,
    this_week: count,
    ready: count,
    ready_no_slot: count,
    waiting: count,
    overdue: count,
    needs_action: count,
    delivered_count: count,
    on_time_pct: z.coerce.number().nullable(),
    avg_days_to_deliver: z.coerce.number().nullable(),
    avg_days_ready_to_delivered: z.coerce.number().nullable(),
  }),
  blocked_by: z.record(z.string(), count),
  status_counts: z.record(z.string(), count),
  attention: z.array(
    z.object({
      id: z.uuid(),
      case_number: z.string(),
      customer_name: z.string(),
      status: z.enum(caseStatuses),
      reason: z.string(),
      promised_date: nullableString,
      slot_start: nullableString,
      assigned_user_name: nullableString,
    }),
  ),
  upcoming: z.array(
    z.object({
      id: z.uuid(),
      case_number: z.string(),
      customer_name: z.string(),
      slot_start: z.string(),
      bay_name: nullableString,
      ready: z.boolean(),
      assigned_user_name: nullableString,
    }),
  ),
  funnel: z.array(z.object({ stage: z.string(), value: count })),
  daily: z.array(z.object({ day: z.string(), booked: count, ready: count, delivered: count })),
  team: z
    .array(
      z.object({
        user_id: z.uuid(),
        name: z.string(),
        open: count,
        needs_action: count,
        delivered: count,
      }),
    )
    .nullable(),
  overrides: z
    .array(
      z.object({
        id: z.uuid(),
        case_number: z.string(),
        customer_name: z.string(),
        at: z.string(),
        reason: nullableString,
        status: z.string(),
      }),
    )
    .nullable(),
  feedback: z.object({
    requested: count,
    completed: count,
    average: z.coerce.number().nullable(),
  }),
});
export type DeliveryDashboard = z.infer<typeof dashboardSchema>;

export async function fetchDeliveryDashboard(
  input: { from: string; to: string; branchId: string },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_delivery_dashboard', {
    target_from_date: input.from || null,
    target_to_date: input.to || null,
    target_branch_id: input.branchId || null,
    target_timezone: browserTimezone(),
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
    pdi_passed: count,
    ready: count,
    slots_booked: count,
    reschedules: count,
    delivered: count,
    on_time_pct: z.coerce.number().nullable(),
    avg_days_booking_to_delivered: z.coerce.number().nullable(),
    avg_days_ready_to_delivered: z.coerce.number().nullable(),
    pdi_defects: count,
    feedback_average: z.coerce.number().nullable(),
    feedback_count: count,
  }),
  daily: z.array(z.object({ day: z.string(), ready: count, delivered: count, pdi: count })),
  people: z
    .array(
      z.object({
        user_id: z.uuid(),
        name: z.string(),
        open_now: count,
        pdi_passed: count,
        ready: count,
        delivered: count,
        reschedules: count,
      }),
    )
    .nullable(),
});
export type DeliveryPerformance = z.infer<typeof performanceSchema>;

export async function fetchDeliveryPerformance(
  input: { from: string; to: string; userId?: string | null },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_delivery_performance', {
    target_from_date: input.from || null,
    target_to_date: input.to || null,
    target_user_id: input.userId ?? null,
    target_timezone: browserTimezone(),
  });
  return performanceSchema.parse(await readRpc(request, signal));
}

// ------------------------------------------------------------------ Sales side
const bookingDeliverySchema = z.array(
  z.object({
    id: z.uuid(),
    branch_id: z.uuid(),
    case_number: z.string(),
    booking_id: z.uuid(),
    booking_number: z.string(),
    status: z.enum(caseStatuses),
    promised_date: nullableString,
    assigned_user_name: nullableString,
    readiness: z
      .object({
        ready: z.boolean(),
        lines: z.array(readinessLineSchema),
      })
      .nullable(),
    slot: z
      .object({ starts_at: z.string(), bay_name: z.string(), customer_informed: z.boolean() })
      .nullable(),
    delivered_at: nullableString,
    gate_pass_number: nullableString,
    close_reason: nullableString,
    updated_at: z.string(),
  }),
);
export type BookingDelivery = z.infer<typeof bookingDeliverySchema>[number];

export async function fetchBookingDelivery(
  input: { bookingId?: string | null; customerId?: string | null },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_booking_delivery', {
    target_booking_id: input.bookingId ?? null,
    target_customer_id: input.customerId ?? null,
  });
  return bookingDeliverySchema.parse((await readRpc(request, signal)) ?? []);
}

// ------------------------------------------------------------------ writes
async function call<T>(name: string, args: Record<string, unknown>, schema: z.ZodType<T>) {
  const { data, error } = await createClient().rpc(name, args);
  if (error) throw error;
  return schema.parse(data);
}
const caseResult = z
  .object({
    id: z.uuid(),
    status: z.string(),
    version: z.coerce.number(),
    gate_pass_number: nullableString.optional(),
  })
  .passthrough();

export type CaseWorkAction =
  'TAKE' | 'RELEASE' | 'ASSIGN' | 'NOTE' | 'FOLLOWUP' | 'PRIORITY' | 'PROMISED' | 'REOPEN';

export function updateDeliveryCaseWork(input: {
  caseId: string;
  version: number;
  action: CaseWorkAction;
  note?: string | null;
  assignee?: string | null;
  followupAt?: string | null;
  priority?: string | null;
  promisedDate?: string | null;
}) {
  return call(
    'update_delivery_case_work',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_action: input.action,
      target_note: input.note ?? null,
      target_assignee: input.assignee ?? null,
      target_followup_at: input.followupAt ?? null,
      target_priority: input.priority ?? null,
      target_promised_date: input.promisedDate ?? null,
    },
    caseResult,
  );
}

export function assignDeliveryCases(input: { caseIds: string[]; assignee: string; note?: string }) {
  return call(
    'assign_delivery_cases',
    {
      target_case_ids: input.caseIds,
      target_assignee: input.assignee,
      target_note: input.note ?? null,
    },
    z.object({ assigned: count, skipped: count }),
  );
}

export type PdiAction = 'START' | 'SAVE' | 'PASS' | 'REOPEN';

export function saveDeliveryPdi(input: {
  caseId: string;
  version: number;
  action: PdiAction;
  items?: { id: string; status: PdiPointStatus; defect_notes?: string | null }[];
  technician?: string | null;
  notes?: string | null;
}) {
  return call(
    'save_delivery_pdi',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_action: input.action,
      target_items: input.items ?? [],
      target_technician: input.technician ?? null,
      target_notes: input.notes ?? null,
    },
    caseResult,
  );
}

export type ChecklistState = 'DONE' | 'NOT_NEEDED' | 'OPEN';

export function setDeliveryChecklist(input: {
  caseId: string;
  version: number;
  items: { id: string; state: ChecklistState }[];
}) {
  return call(
    'set_delivery_checklist',
    { target_case_id: input.caseId, expected_version: input.version, target_items: input.items },
    caseResult,
  );
}

export function setDeliveryReady(input: {
  caseId: string;
  version: number;
  ready: boolean;
  note?: string | null;
}) {
  return call(
    'set_delivery_ready',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_ready: input.ready,
      target_note: input.note ?? null,
    },
    caseResult,
  );
}

export function bookDeliverySlot(input: {
  caseId: string;
  version: number;
  bayId: string;
  startsAt: string;
  note?: string | null;
}) {
  return call(
    'book_delivery_slot',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_bay_id: input.bayId,
      target_starts_at: input.startsAt,
      target_note: input.note ?? null,
    },
    caseResult,
  );
}

export function cancelDeliverySlot(input: { caseId: string; version: number; reason: string }) {
  return call(
    'cancel_delivery_slot',
    { target_case_id: input.caseId, expected_version: input.version, target_reason: input.reason },
    caseResult,
  );
}

export function markDeliveryCustomerInformed(input: {
  caseId: string;
  version: number;
  channel: InformChannel;
  note?: string | null;
}) {
  return call(
    'mark_delivery_customer_informed',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_channel: input.channel,
      target_note: input.note ?? null,
    },
    caseResult,
  );
}

export function overrideDeliveryPayment(input: {
  caseId: string;
  version: number;
  reason: string;
  clear?: boolean;
}) {
  return call(
    'override_delivery_payment',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_reason: input.reason,
      target_clear: input.clear ?? false,
    },
    caseResult,
  );
}

export type HandoverInput = {
  delivered_at?: string | null;
  odometer_km: number;
  fuel_level: FuelLevel;
  keys_handed: number;
  walkaround_done: boolean;
  app_setup_done: boolean;
  first_service_due?: string | null;
  received_by_name?: string | null;
  handed_documents: string[];
  photo_file_ids: string[];
  signature_file_id: string;
  note?: string | null;
};

export function completeDeliveryHandover(input: {
  caseId: string;
  version: number;
  handover: HandoverInput;
}) {
  return call(
    'complete_delivery_handover',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_handover: input.handover,
    },
    caseResult,
  );
}

export function closeDeliveryCase(input: { caseId: string; version: number; reason: string }) {
  return call(
    'close_delivery_case',
    { target_case_id: input.caseId, expected_version: input.version, target_reason: input.reason },
    caseResult,
  );
}

export function saveDeliveryBay(input: {
  bayId: string | null;
  version: number | null;
  bay: { branch_id: string; name: string; active: boolean; sort_order: number };
}) {
  return call(
    'save_delivery_bay',
    { target_bay_id: input.bayId, expected_version: input.version, target_bay: input.bay },
    z.object({ id: z.uuid(), version: z.coerce.number() }).passthrough(),
  );
}

export function saveDeliverySettings(input: {
  version: number;
  settings: { slot_minutes: number; day_start: string; day_end: string; days_ahead: number };
}) {
  return call(
    'save_delivery_settings',
    { expected_version: input.version, target_settings: input.settings },
    z.object({ version: z.coerce.number() }).passthrough(),
  );
}

// ------------------------------------------------------------------ errors and formatting
const deliveryErrors: Record<string, string> = {
  DELIVERY_PERMISSION_REQUIRED: 'Your role cannot use the Delivery desk.',
  DELIVERY_CASE_NOT_FOUND: 'This delivery is gone or outside your branches.',
  DELIVERY_CASE_VERSION_CONFLICT:
    'Someone changed this delivery a moment ago. It has been refreshed.',
  DELIVERY_CASE_NOT_YOURS: 'Take the case first, or ask the Delivery Manager to give it to you.',
  DELIVERY_CASE_ALREADY_TAKEN: 'Someone else took this case a moment ago.',
  DELIVERY_LEAD_REQUIRED: 'Only the Delivery Manager can do this.',
  DELIVERY_CASE_CLOSED: 'The case is cancelled. The Delivery Manager can reopen it.',
  DELIVERY_CASE_DELIVERED: 'The car has already been delivered.',
  DELIVERY_CASE_NOT_CLOSED: 'Only a cancelled case can be reopened.',
  DELIVERY_BOOKING_CANCELLED: 'The booking is cancelled, so the delivery cannot reopen.',
  DELIVERY_ASSIGNEE_INVALID: 'That person does not work Delivery in this branch.',
  DELIVERY_REASON_REQUIRED: 'Give a reason (at least a few words).',
  DELIVERY_NOTE_REQUIRED: 'Write the note first.',
  INVALID_DELIVERY_FOLLOWUP: 'Pick a follow-up within the next 180 days.',
  INVALID_DELIVERY_PROMISED_DATE: 'Pick a promised date from today up to a year ahead.',
  INVALID_DELIVERY_ACTION: 'That action is not allowed here.',
  DELIVERY_CAR_NOT_ALLOCATED: 'No car yet: Inventory has to allocate one first.',
  DELIVERY_NEEDS_FINANCE: 'The loan is not cleared yet (Finance needs the DO from the bank).',
  DELIVERY_NEEDS_INSURANCE: 'The car is not insured yet (Insurance desk).',
  DELIVERY_NEEDS_REGISTRATION:
    'The car has no registration number or valid temporary registration yet (RTO desk).',
  DELIVERY_NEEDS_PAYMENT:
    'Payment is not covered yet. Collect the balance, or the Delivery Manager can allow it with a reason.',
  DELIVERY_ACCESSORIES_PENDING: 'Some accessories are not fitted yet.',
  DELIVERY_PDI_NOT_PASSED: 'The PDI has not passed yet.',
  DELIVERY_PREPARATION_INCOMPLETE: 'Finish the preparation checklist first.',
  DELIVERY_DOCUMENTS_INCOMPLETE: 'Some documents are not ready yet.',
  DELIVERY_NOT_READY: 'Mark the car Ready before handing it over.',
  DELIVERY_NEEDS_EXCHANGE_CAR:
    'The customer’s old car is not taken in yet. The Exchange desk takes it in first; it credits the booking.',
  INVALID_DELIVERY_PDI: 'Check the PDI entries.',
  PDI_DEFECT_NOTE_REQUIRED: 'Write what the defect is (and how it was fixed).',
  PDI_CHECKLIST_INCOMPLETE: 'Check every PDI point before passing it.',
  PDI_UNRESOLVED_DEFECTS_REMAIN: 'Fix every defect (mark it Fixed) before passing the PDI.',
  PDI_TECHNICIAN_REQUIRED: 'Name the technician who did the PDI.',
  PDI_ALREADY_CERTIFIED: 'The PDI has passed. The Delivery Manager can reopen it.',
  PDI_ITEM_NOT_FOUND: 'That PDI point is gone. Refresh the case.',
  INVALID_DELIVERY_CHECKLIST_UPDATE: 'That checklist change is not allowed.',
  DELIVERY_CHECKLIST_ITEM_NOT_FOUND: 'That checklist item is gone. Refresh the case.',
  DELIVERY_CHECKLIST_ITEM_REQUIRED: 'This item is required; it cannot be marked not needed.',
  INVALID_DELIVERY_SLOT: 'Pick a bay and a time.',
  DELIVERY_BAY_INVALID: 'That bay is not active in this branch.',
  DELIVERY_SLOT_TAKEN: 'That slot was just booked for another car. Pick another time or bay.',
  DELIVERY_SLOT_IN_PAST: 'That time has already passed.',
  DELIVERY_SLOT_TOO_FAR: 'That date is too far ahead for the planner.',
  DELIVERY_SLOT_OUTSIDE_HOURS: 'That time is outside delivery hours.',
  DELIVERY_SLOT_NOT_BOOKED: 'There is no slot booked for this car.',
  DELIVERY_PAYMENT_ALREADY_COVERED: 'Payment is already covered, so there is nothing to allow.',
  INVALID_DELIVERY_HANDOVER:
    'Check the handover: odometer 0–5000 km, fuel level, 1–4 keys, delivery time within 3 days.',
  DELIVERY_WALKAROUND_REQUIRED: 'Tick the feature walk-around with the customer.',
  DELIVERY_DOCUMENTS_NOT_HANDED: 'Hand over the invoice, insurance policy and RC/TR.',
  DELIVERY_PHOTO_REQUIRED: 'Add at least one delivery photo.',
  DELIVERY_SIGNATURE_REQUIRED: "Upload the customer's signed delivery acknowledgement.",
  DELIVERY_FILE_INVALID: 'Upload the file to this delivery first.',
  INVALID_DELIVERY_BAY: 'Give the bay a name (2–60 characters).',
  DELIVERY_BAY_EXISTS: 'A bay with that name already exists in this branch.',
  DELIVERY_BAY_NOT_FOUND: 'That bay is gone. Refresh the list.',
  DELIVERY_BAY_VERSION_CONFLICT: 'This bay was changed a moment ago. It has been refreshed.',
  DELIVERY_BAY_HAS_SLOTS: 'Move or cancel the upcoming slots in this bay first.',
  INVALID_DELIVERY_SETTINGS: 'Slots 15–240 minutes, opening before closing, and 1–120 days ahead.',
  DELIVERY_SETTINGS_VERSION_CONFLICT:
    'The settings were changed a moment ago. They have been refreshed.',
  INVALID_DELIVERY_QUERY: 'That filter is not valid.',
  INVALID_DELIVERY_PERIOD: 'Pick a period of up to 400 days.',
  BRANCH_ACCESS_REQUIRED: 'That branch is outside your access.',
  DOCUMENT_UPLOAD_PRESIGN_FAILED:
    'The file could not be uploaded. Check its type (PDF or image) and size.',
  DOCUMENT_UPLOAD_TRANSFER_FAILED: 'The upload was interrupted. Try again.',
  DOCUMENT_UPLOAD_FINALIZE_FAILED: 'The upload could not be confirmed. Try again.',
  DELIVERY_FILE_TOO_LARGE: 'The file is over 15 MB. Send a smaller scan or photo.',
};

export function deliveryErrorText(error: unknown) {
  const message = (error as { message?: string } | null)?.message ?? '';
  return deliveryErrors[message] ?? 'That did not work. Refresh and try again.';
}

export function isDeliveryConflict(error: unknown) {
  const message = (error as { message?: string } | null)?.message ?? '';
  return (
    message.endsWith('VERSION_CONFLICT') ||
    message === 'DELIVERY_CASE_ALREADY_TAKEN' ||
    message === 'DELIVERY_SLOT_TAKEN'
  );
}

export function browserTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata';
  } catch {
    return 'Asia/Kolkata';
  }
}

export { rupees } from '@/features/insurance/insurance-api';
