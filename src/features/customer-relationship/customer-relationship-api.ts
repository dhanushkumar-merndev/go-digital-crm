import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { readRpc } from '@/lib/supabase/read-rpc';

// The Customer Relationship desk (owner plan 2026-12-16, docs/customer-relationship/README.md).
// Calls after delivery (day 1, 7, 30) and through the car's life (birthday, anniversary, first
// service, insurance renewal); complaints and queries sent to the department they are about, past
// the deadline to the Customer Relationship Manager and then the branch's Sales Manager; and the
// feedback form and Google review. Reads and writes go through the care RPCs only.

const count = z.coerce.number().int().nonnegative();
const score = z.coerce.number().nullable();
const nullableString = z.string().nullable();
const id = z.string().min(1);
const version = z.coerce.number().int().positive();

// ------------------------------------------------------------------ calls: vocabulary
export const callStatuses = ['DUE', 'DONE', 'UNREACHABLE', 'SKIPPED', 'CANCELLED'] as const;
export type CareCallStatus = (typeof callStatuses)[number];
export const callStatusLabels: Record<CareCallStatus, string> = {
  DUE: 'Due',
  DONE: 'Done',
  UNREACHABLE: 'Could not reach',
  SKIPPED: 'Skipped',
  CANCELLED: 'Cancelled',
};
export const callStatusVariant: Record<
  CareCallStatus,
  'warning' | 'success' | 'secondary' | 'rose'
> = {
  DUE: 'warning',
  DONE: 'success',
  UNREACHABLE: 'rose',
  SKIPPED: 'secondary',
  CANCELLED: 'secondary',
};

export const callTypes = [
  'DAY_1',
  'DAY_7',
  'DAY_30',
  'BIRTHDAY',
  'WEDDING_ANNIVERSARY',
  'DELIVERY_ANNIVERSARY',
  'FIRST_SERVICE',
  'INSURANCE_RENEWAL',
] as const;
export type CareCallType = (typeof callTypes)[number];
export const callTypeLabels: Record<CareCallType, string> = {
  DAY_1: 'Day 1 call',
  DAY_7: 'Day 7 call',
  DAY_30: 'Day 30 call',
  BIRTHDAY: 'Birthday',
  WEDDING_ANNIVERSARY: 'Wedding anniversary',
  DELIVERY_ANNIVERSARY: 'Car anniversary',
  FIRST_SERVICE: 'First service due',
  INSURANCE_RENEWAL: 'Insurance renewal',
};
export const callTypeVariant: Record<
  CareCallType,
  'info' | 'cyan' | 'teal' | 'violet' | 'indigo' | 'orange' | 'sky'
> = {
  DAY_1: 'info',
  DAY_7: 'cyan',
  DAY_30: 'teal',
  BIRTHDAY: 'violet',
  WEDDING_ANNIVERSARY: 'violet',
  DELIVERY_ANNIVERSARY: 'indigo',
  FIRST_SERVICE: 'orange',
  INSURANCE_RENEWAL: 'sky',
};
export const isAfterDeliveryCall = (type: string) =>
  type === 'DAY_1' || type === 'DAY_7' || type === 'DAY_30';

export const callViews = [
  'MINE',
  'UNASSIGNED',
  'TODAY',
  'OVERDUE',
  'DAY_1',
  'DAY_7',
  'DAY_30',
  'OCCASIONS',
  'SERVICE',
  'RENEWAL',
  'DONE',
  'ALL',
] as const;
export type CareCallView = (typeof callViews)[number];
export const callViewLabels: Record<CareCallView, string> = {
  MINE: 'My calls',
  UNASSIGNED: 'Not taken',
  TODAY: 'Today',
  OVERDUE: 'Overdue',
  DAY_1: 'Day 1',
  DAY_7: 'Day 7',
  DAY_30: 'Day 30',
  OCCASIONS: 'Birthdays & anniversaries',
  SERVICE: 'Service due',
  RENEWAL: 'Insurance renewal',
  DONE: 'Done',
  ALL: 'All',
};

export const callSorts = ['due:asc', 'due:desc', 'updated:desc', 'score:asc'] as const;
export type CareCallSort = (typeof callSorts)[number];
export const callSortLabels: Record<CareCallSort, string> = {
  'due:asc': 'Due, oldest first',
  'due:desc': 'Due, latest first',
  'updated:desc': 'Recently updated',
  'score:asc': 'Lowest score first',
};

export const callOutcomes = [
  'SPOKE',
  'NOT_REACHABLE',
  'SWITCHED_OFF',
  'CALL_BACK',
  'WRONG_NUMBER',
  'DECLINED',
] as const;
export type CareCallOutcome = (typeof callOutcomes)[number];
export const callOutcomeLabels: Record<CareCallOutcome, string> = {
  SPOKE: 'Spoke to the customer',
  NOT_REACHABLE: 'Not reachable',
  SWITCHED_OFF: 'Switched off',
  CALL_BACK: 'Asked to call back',
  WRONG_NUMBER: 'Wrong number',
  DECLINED: 'Did not want to talk',
};

export const feedbackChannels = ['WHATSAPP', 'SMS', 'EMAIL', 'MANUAL'] as const;
export type FeedbackChannel = (typeof feedbackChannels)[number];
export const feedbackChannelLabels: Record<FeedbackChannel, string> = {
  WHATSAPP: 'WhatsApp',
  SMS: 'SMS',
  EMAIL: 'Email',
  MANUAL: 'Shared by hand',
};

// ------------------------------------------------------------------ cases: vocabulary
export const caseStatuses = [
  'NEW',
  'IN_PROGRESS',
  'WITH_DEPARTMENT',
  'RESOLVED',
  'CLOSED',
] as const;
export type CareCaseStatus = (typeof caseStatuses)[number];
export const caseStatusLabels: Record<CareCaseStatus, string> = {
  NEW: 'Not taken',
  IN_PROGRESS: 'Working',
  WITH_DEPARTMENT: 'With department',
  RESOLVED: 'Resolved',
  CLOSED: 'Closed',
};
export const caseStatusVariant: Record<
  CareCaseStatus,
  'warning' | 'info' | 'violet' | 'success' | 'secondary'
> = {
  NEW: 'warning',
  IN_PROGRESS: 'info',
  WITH_DEPARTMENT: 'violet',
  RESOLVED: 'success',
  CLOSED: 'secondary',
};
export const isOpenCase = (status: string) =>
  status === 'NEW' || status === 'IN_PROGRESS' || status === 'WITH_DEPARTMENT';

export const caseTypes = ['COMPLAINT', 'DOCUMENTATION_QUERY', 'SALES_EXPERIENCE', 'OTHER'] as const;
export type CareCaseType = (typeof caseTypes)[number];
export const caseTypeLabels: Record<string, string> = {
  COMPLAINT: 'Complaint',
  DOCUMENTATION_QUERY: 'Documents query',
  SALES_EXPERIENCE: 'Sales experience',
  OTHER: 'Other query',
  DELIVERY_FOLLOWUP: 'Delivery follow-up',
  FEEDBACK: 'Feedback',
  REVIEW_REQUEST: 'Review request',
};

export const casePriorities = ['URGENT', 'HIGH', 'NORMAL', 'LOW'] as const;
export type CareCasePriority = (typeof casePriorities)[number];
export const casePriorityLabels: Record<CareCasePriority, string> = {
  URGENT: 'Urgent',
  HIGH: 'High',
  NORMAL: 'Normal',
  LOW: 'Low',
};
export const casePriorityVariant: Record<string, 'rose' | 'orange' | 'secondary' | 'info'> = {
  URGENT: 'rose',
  HIGH: 'orange',
  NORMAL: 'info',
  LOW: 'secondary',
};

export const departments = [
  'SALES',
  'FINANCE',
  'INSURANCE',
  'RTO',
  'DELIVERY',
  'EXCHANGE',
  'INVENTORY',
  'ACCESSORIES',
] as const;
export type CareDepartment = (typeof departments)[number];
export const departmentLabels: Record<CareDepartment, string> = {
  SALES: 'Sales',
  FINANCE: 'Finance',
  INSURANCE: 'Insurance',
  RTO: 'RTO',
  DELIVERY: 'Delivery',
  EXCHANGE: 'Exchange',
  INVENTORY: 'Inventory',
  ACCESSORIES: 'Accessories',
};

// Why a complaint happened; asked when it is resolved or closed.
export const rootCauses = [
  'PROCESS_NOT_FOLLOWED',
  'COMMUNICATION_GAP',
  'DEPARTMENT_DELAY',
  'VEHICLE_DEFECT',
  'DOCUMENTATION_ERROR',
  'STAFF_BEHAVIOUR',
  'PRICING_BILLING',
  'CUSTOMER_EXPECTATION',
  'OTHER',
] as const;
export type RootCause = (typeof rootCauses)[number];
export const rootCauseLabels: Record<RootCause, string> = {
  PROCESS_NOT_FOLLOWED: 'Process not followed',
  COMMUNICATION_GAP: 'Communication gap',
  DEPARTMENT_DELAY: 'Delay by a department',
  VEHICLE_DEFECT: 'Vehicle defect',
  DOCUMENTATION_ERROR: 'Documentation error',
  STAFF_BEHAVIOUR: 'Staff behaviour',
  PRICING_BILLING: 'Pricing or billing',
  CUSTOMER_EXPECTATION: 'Customer expectation',
  OTHER: 'Other',
};

/** NPS from a count of promoters (9-10), passives (7-8) and detractors (0-6). */
export function npsLabel(value: number | null | undefined) {
  if (value === null || value === undefined) return '—';
  return value > 0 ? `+${value}` : String(value);
}

export const caseChannels = [
  'CALL',
  'WALK_IN',
  'WHATSAPP',
  'EMAIL',
  'FEEDBACK_FORM',
  'FOLLOWUP_CALL',
  'SOCIAL',
  'OTHER',
] as const;
export type CareCaseChannel = (typeof caseChannels)[number];
export const caseChannelLabels: Record<CareCaseChannel, string> = {
  CALL: 'Customer called',
  WALK_IN: 'Walk-in',
  WHATSAPP: 'WhatsApp',
  EMAIL: 'Email',
  FEEDBACK_FORM: 'Feedback form',
  FOLLOWUP_CALL: 'Follow-up call',
  SOCIAL: 'Social media',
  OTHER: 'Other',
};
/** Channels a person picks when they log a case by hand. */
export const manualCaseChannels: readonly CareCaseChannel[] = [
  'CALL',
  'WALK_IN',
  'WHATSAPP',
  'EMAIL',
  'SOCIAL',
  'OTHER',
];

export const caseCategories = [
  'Vehicle problem',
  'Documents / RC',
  'Loan',
  'Insurance',
  'Registration / number plate',
  'Accessories',
  'Delivery experience',
  'Sales experience',
  'Billing / refund',
  'Exchange car',
  'Other',
] as const;

export const caseViews = [
  'MINE',
  'UNASSIGNED',
  'ATTENTION',
  'PAST_DEADLINE',
  'WITH_DEPARTMENT',
  'OPEN',
  'RESOLVED',
  'CLOSED',
  'ALL',
] as const;
export type CareCaseView = (typeof caseViews)[number];
export const caseViewLabels: Record<CareCaseView, string> = {
  MINE: 'My cases',
  UNASSIGNED: 'Not taken',
  ATTENTION: 'Needs action',
  PAST_DEADLINE: 'Past deadline',
  WITH_DEPARTMENT: 'With department',
  OPEN: 'Open',
  RESOLVED: 'Resolved',
  CLOSED: 'Closed',
  ALL: 'All',
};

export const caseSorts = ['deadline:asc', 'created:desc', 'updated:desc'] as const;
export type CareCaseSort = (typeof caseSorts)[number];
export const caseSortLabels: Record<CareCaseSort, string> = {
  'deadline:asc': 'Deadline, soonest',
  'created:desc': 'Newest first',
  'updated:desc': 'Recently updated',
};

export const feedbackViews = ['RECEIVED', 'AWAITING', 'LOW', 'REVIEWS', 'ALL'] as const;
export type FeedbackView = (typeof feedbackViews)[number];
export const feedbackViewLabels: Record<FeedbackView, string> = {
  RECEIVED: 'Received',
  AWAITING: 'Awaiting reply',
  LOW: 'Low ratings',
  REVIEWS: 'Sent to Google',
  ALL: 'All',
};

const branchSchema = z.object({ id, name: z.string() });
export type CareBranch = z.infer<typeof branchSchema>;

const eventSchema = z.object({
  id,
  event: z.string(),
  from_status: nullableString,
  to_status: nullableString,
  note: nullableString,
  actor_name: nullableString,
  created_at: z.string(),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
});
export type CareEvent = z.infer<typeof eventSchema>;

const questionSchema = z.object({
  code: z.string(),
  label: z.string(),
  answer_type: z.enum(['YES_NO', 'RATING', 'TEXT']),
  unhappy_answer: nullableString,
});
export type CareQuestion = z.infer<typeof questionSchema>;
const answersSchema = z.record(z.string(), z.union([z.string(), z.number()]));
export type CareAnswers = z.infer<typeof answersSchema>;

const shortCallSchema = z.object({
  id,
  call_number: z.string(),
  call_type_label: z.string(),
  due_on: z.string(),
  status: z.string(),
  score,
  unhappy: z.boolean().nullable(),
});
export type CareShortCall = z.infer<typeof shortCallSchema>;

// ------------------------------------------------------------------ call list
const callRowSchema = z.object({
  id,
  call_number: z.string(),
  call_type: z.enum(callTypes),
  call_type_label: z.string(),
  status: z.enum(callStatuses),
  version,
  due_on: z.string(),
  reason: nullableString,
  branch_id: id,
  branch_name: nullableString,
  customer_id: id,
  customer_name: z.string(),
  customer_phone: nullableString,
  booking_id: id.nullable(),
  booking_number: nullableString,
  car: nullableString,
  assigned_user_id: id.nullable(),
  assigned_user_name: nullableString,
  attempts: count,
  last_attempt_at: nullableString,
  last_outcome: nullableString,
  score,
  unhappy: z.boolean().nullable(),
  case_id: id.nullable(),
  case_number: nullableString,
  feedback_sent_at: nullableString,
  done_at: nullableString,
  attention: nullableString,
  updated_at: z.string(),
});
export type CareCallRow = z.infer<typeof callRowSchema>;

const callPageSchema = z.object({
  total: count,
  today: z.string(),
  view_counts: z.record(z.string(), count),
  kpis: z.object({
    due_today: count,
    overdue: count,
    not_taken: count,
    done_today: count,
    unreachable_month: count,
    average_score_month: score,
  }),
  is_lead: z.boolean(),
  viewer_id: id,
  branches: z.array(branchSchema),
  rows: z.array(callRowSchema),
});
export type CareCallPage = z.infer<typeof callPageSchema>;

export type CareCallQuery = {
  view: CareCallView;
  branchId: string;
  assignee: string;
  search: string;
  sort: CareCallSort;
  page: number;
  pageSize: 25 | 50 | 100;
};

export async function fetchCareCalls(query: CareCallQuery, signal?: AbortSignal) {
  const request = createClient().rpc('get_care_call_page', {
    target_view: query.view,
    target_branch_id: query.branchId || null,
    target_assignee: query.assignee || null,
    target_search: query.search.trim() || null,
    target_sort: query.sort,
    page_number: query.page,
    page_size: query.pageSize,
    target_timezone: browserTimezone(),
  });
  return callPageSchema.parse(await readRpc(request, signal));
}

// ------------------------------------------------------------------ call detail
const callDetailSchema = z.object({
  id,
  call_number: z.string(),
  call_type: z.enum(callTypes),
  call_type_label: z.string(),
  status: z.enum(callStatuses),
  version,
  due_on: z.string(),
  reason: nullableString,
  branch_id: id,
  branch_name: nullableString,
  assigned_user_id: id.nullable(),
  assigned_user_name: nullableString,
  attempts: count,
  max_attempts: count,
  low_score: count,
  last_attempt_at: nullableString,
  last_outcome: nullableString,
  answers: answersSchema.nullable(),
  score,
  unhappy: z.boolean().nullable(),
  remarks: nullableString,
  skip_reason: nullableString,
  done_at: nullableString,
  done_by_name: nullableString,
  attention: nullableString,
  customer: z.object({
    id,
    name: z.string(),
    phone: nullableString,
    whatsapp_phone: nullableString,
    email: nullableString,
  }),
  booking: z
    .object({
      id,
      booking_number: nullableString,
      car: nullableString,
      consultant_name: nullableString,
      delivered_at: nullableString,
      delivered_by_name: nullableString,
    })
    .nullable(),
  renewal: z.object({ id, due_date: nullableString, status: z.string() }).nullable(),
  feedback: z
    .object({
      id,
      channel: nullableString,
      status: z.string(),
      rating: score,
      comments: nullableString,
      sent_at: nullableString,
      submitted_at: nullableString,
      sent_to_google_at: nullableString,
    })
    .nullable(),
  case: z.object({ id, case_number: z.string(), status: z.string(), stage: z.string() }).nullable(),
  questions: z.array(questionSchema),
  other_calls: z.array(shortCallSchema),
  open_cases: z.array(
    z.object({
      id,
      case_number: z.string(),
      subject: z.string(),
      stage: z.string(),
      sla_due_at: nullableString,
    }),
  ),
  events: z.array(eventSchema),
  permissions: z.object({
    is_lead: z.boolean(),
    can_work: z.boolean(),
    can_take: z.boolean(),
    can_reopen: z.boolean(),
  }),
});
export type CareCallDetail = z.infer<typeof callDetailSchema>;

export async function fetchCareCall(callId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_care_call_detail', { target_call_id: callId });
  return callDetailSchema.parse(await readRpc(request, signal));
}

// ------------------------------------------------------------------ case list
const caseRowSchema = z.object({
  id,
  case_number: z.string(),
  case_type: z.string(),
  category: nullableString,
  channel: nullableString,
  status: z.enum(caseStatuses),
  stage: z.string(),
  priority: z.string(),
  version,
  subject: z.string(),
  branch_id: id,
  branch_name: nullableString,
  customer_id: id,
  customer_name: z.string(),
  customer_phone: nullableString,
  booking_id: id.nullable(),
  booking_number: nullableString,
  department: nullableString,
  department_sent_at: nullableString,
  department_done_at: nullableString,
  assigned_user_id: id.nullable(),
  assigned_user_name: nullableString,
  sla_due_at: nullableString,
  escalated_at: nullableString,
  next_followup_at: nullableString,
  customer_confirmed: z.boolean().nullable(),
  resolved_at: nullableString,
  closed_at: nullableString,
  attention: nullableString,
  created_at: z.string(),
  updated_at: z.string(),
});
export type CareCaseRow = z.infer<typeof caseRowSchema>;

const casePageSchema = z.object({
  total: count,
  view_counts: z.record(z.string(), count),
  kpis: z.object({
    open: count,
    complaints_open: count,
    past_deadline: count,
    with_department: count,
    escalated: count,
    resolved_week: count,
  }),
  is_lead: z.boolean(),
  viewer_id: id,
  branches: z.array(branchSchema),
  rows: z.array(caseRowSchema),
});
export type CareCasePage = z.infer<typeof casePageSchema>;

export type CareCaseQuery = {
  view: CareCaseView;
  branchId: string;
  assignee: string;
  department: string;
  priority: string;
  search: string;
  sort: CareCaseSort;
  page: number;
  pageSize: 25 | 50 | 100;
};

export async function fetchCareCases(query: CareCaseQuery, signal?: AbortSignal) {
  const request = createClient().rpc('get_care_case_page', {
    target_view: query.view,
    target_branch_id: query.branchId || null,
    target_assignee: query.assignee || null,
    target_department: query.department || null,
    target_priority: query.priority || null,
    target_search: query.search.trim() || null,
    target_sort: query.sort,
    page_number: query.page,
    page_size: query.pageSize,
    target_timezone: browserTimezone(),
  });
  return casePageSchema.parse(await readRpc(request, signal));
}

// ------------------------------------------------------------------ case detail
const caseDetailSchema = z.object({
  id,
  case_number: z.string(),
  case_type: z.string(),
  category: nullableString,
  channel: nullableString,
  status: z.enum(caseStatuses),
  stage: z.string(),
  priority: z.string(),
  version,
  subject: z.string(),
  description: nullableString,
  branch_id: id,
  branch_name: nullableString,
  assigned_user_id: id.nullable(),
  assigned_user_name: nullableString,
  created_at: z.string(),
  created_by_name: nullableString,
  updated_at: z.string(),
  sla_due_at: nullableString,
  deadline_breached_at: nullableString,
  escalated_at: nullableString,
  next_followup_at: nullableString,
  followup_note: nullableString,
  resolution: nullableString,
  resolved_at: nullableString,
  resolved_by_name: nullableString,
  customer_confirmed: z.boolean().nullable(),
  closed_at: nullableString,
  closed_by_name: nullableString,
  close_reason: nullableString,
  root_cause: nullableString,
  root_cause_label: nullableString,
  corrective_action: nullableString,
  reopened_count: count,
  attention: nullableString,
  customer: z.object({ id, name: z.string(), phone: nullableString, email: nullableString }),
  booking: z
    .object({
      id,
      booking_number: nullableString,
      car: nullableString,
      consultant_name: nullableString,
      status: nullableString,
    })
    .nullable(),
  department: z.object({
    code: z.enum(departments).nullable(),
    label: nullableString,
    sent_at: nullableString,
    sent_by_name: nullableString,
    note: nullableString,
    reply: nullableString,
    replied_at: nullableString,
    replied_by_name: nullableString,
    done_at: nullableString,
    managers: z.array(z.string()),
  }),
  escalation: z
    .object({
      id,
      status: z.string(),
      severity: nullableString,
      assigned_user_name: nullableString,
    })
    .nullable(),
  source_call: z
    .object({
      id,
      call_number: z.string(),
      call_type_label: z.string(),
      done_at: nullableString,
      score,
      remarks: nullableString,
      answers: answersSchema.nullable(),
      questions: z.array(questionSchema),
    })
    .nullable(),
  source_feedback: z
    .object({ id, rating: score, comments: nullableString, submitted_at: nullableString })
    .nullable(),
  customer_calls: z.array(shortCallSchema),
  events: z.array(eventSchema),
  permissions: z.object({
    is_lead: z.boolean(),
    is_desk: z.boolean(),
    is_department_manager: z.boolean(),
    can_work: z.boolean(),
    can_take: z.boolean(),
    can_reply: z.boolean(),
    can_close: z.boolean(),
    can_reopen: z.boolean(),
  }),
});
export type CareCaseDetail = z.infer<typeof caseDetailSchema>;

export async function fetchCareCase(caseId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_care_case_detail', { target_case_id: caseId });
  return caseDetailSchema.parse(await readRpc(request, signal));
}

const assigneeSchema = z.object({
  id,
  name: z.string(),
  role: z.string(),
  calls_due: count,
  open_cases: count,
});
export type CareAssignee = z.infer<typeof assigneeSchema>;

export async function fetchCareAssignees(branchId: string | null, signal?: AbortSignal) {
  const request = createClient().rpc('get_care_assignees', { target_branch_id: branchId });
  return z.array(assigneeSchema).parse((await readRpc(request, signal)) ?? []);
}

const customerOptionSchema = z.object({
  customer_id: id,
  customer_name: z.string(),
  phone: nullableString,
  booking_id: id.nullable(),
  booking_number: nullableString,
  branch_id: id.nullable(),
  vehicle: nullableString,
});
export type CareCustomerOption = z.infer<typeof customerOptionSchema>;

export async function fetchCareCustomerOptions(search: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_customer_care_customer_options', {
    target_search: search.trim(),
    target_limit: 20,
  });
  return z.array(customerOptionSchema).parse((await readRpc(request, signal)) ?? []);
}

// ------------------------------------------------------------------ department side
const departmentCaseSchema = z.object({
  id,
  case_number: z.string(),
  subject: z.string(),
  customer_name: z.string(),
  booking_number: nullableString,
  priority: z.string(),
  status: z.string(),
  department: z.string(),
  department_label: z.string(),
  sent_at: nullableString,
  replied_at: nullableString,
  done_at: nullableString,
  sla_due_at: nullableString,
});
export type DepartmentCareCase = z.infer<typeof departmentCaseSchema>;

export async function fetchDepartmentCareCases(includeDone: boolean, signal?: AbortSignal) {
  const request = createClient().rpc('get_department_care_cases', {
    target_include_done: includeDone,
  });
  return z.array(departmentCaseSchema).parse((await readRpc(request, signal)) ?? []);
}

const overviewSchema = z.object({
  can_open: z.boolean(),
  average_score: score,
  calls: z.array(shortCallSchema.extend({ done_at: nullableString, done_by_name: nullableString })),
  cases: z.array(
    z.object({
      id,
      case_number: z.string(),
      subject: z.string(),
      category: nullableString,
      status: z.string(),
      stage: z.string(),
      department: nullableString,
      created_at: z.string(),
      resolved_at: nullableString,
      resolution: nullableString,
    }),
  ),
});
export type CustomerCareOverview = z.infer<typeof overviewSchema>;

export async function fetchCustomerCareOverview(customerId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_customer_care_overview', {
    target_customer_id: customerId,
  });
  return overviewSchema.parse(await readRpc(request, signal));
}

// ------------------------------------------------------------------ dashboard
const dashboardSchema = z.object({
  today: z.string(),
  is_lead: z.boolean(),
  branches: z.array(branchSchema),
  kpis: z.object({
    calls_today: count,
    calls_overdue: count,
    my_calls: count,
    calls_not_taken: count,
    complaints_open: count,
    cases_open: count,
    past_deadline: count,
    with_department: count,
    resolved_week: count,
    csi_month: score,
    csi_last_month: score,
    nps_month: score,
    nps_last_month: score,
    promoters_month: count,
    passives_month: count,
    detractors_month: count,
    feedback_sent_month: count,
    feedback_received_month: count,
    reviews_sent_month: count,
    unreachable_month: count,
  }),
  attention: z.array(
    z.object({
      kind: z.string(),
      id,
      number: z.string(),
      title: z.string(),
      customer_name: nullableString,
      reason: z.string(),
      sort: nullableString,
    }),
  ),
  score_trend: z.array(z.object({ week: z.string(), score, nps: score, calls: count })),
  by_department: z.array(
    z.object({ department: z.string(), label: z.string(), open: count, total: count }),
  ),
  root_causes: z
    .array(z.object({ root_cause: z.string(), label: z.string(), total: count }))
    .default([]),
  call_outcomes: z.object({ spoke: count, unhappy: count, unreachable: count, skipped: count }),
  csi_by_branch: z
    .array(z.object({ name: z.string(), score, nps: score, calls: count }))
    .optional(),
  csi_by_consultant: z
    .array(z.object({ name: z.string(), score, nps: score, calls: count }))
    .optional(),
  team: z
    .array(
      z.object({
        id,
        name: z.string(),
        calls_due: count,
        calls_done_month: count,
        open_cases: count,
        past_deadline: count,
      }),
    )
    .optional(),
});
export type CustomerRelationshipDashboard = z.infer<typeof dashboardSchema>;

export async function fetchCustomerRelationshipDashboard(
  branchId: string | null,
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_customer_relationship_dashboard', {
    target_branch_id: branchId,
    target_timezone: browserTimezone(),
  });
  return dashboardSchema.parse(await readRpc(request, signal));
}

// ------------------------------------------------------------------ feedback & reviews
const feedbackRowSchema = z.object({
  id,
  status: z.string(),
  channel: nullableString,
  branch_name: nullableString,
  customer_id: id.nullable(),
  customer_name: nullableString,
  customer_phone: nullableString,
  booking_id: id.nullable(),
  booking_number: nullableString,
  car: nullableString,
  rating: score,
  comments: nullableString,
  review_keywords: z.array(z.string()).nullable(),
  sent_at: nullableString,
  submitted_at: nullableString,
  sent_to_google_at: nullableString,
  link_expires_at: nullableString,
  case_id: id.nullable(),
  case_number: nullableString,
  case_stage: nullableString,
});
export type CareFeedbackRow = z.infer<typeof feedbackRowSchema>;

const feedbackPageSchema = z.object({
  total: count,
  view_counts: z.record(z.string(), count),
  kpis: z.object({
    received_month: count,
    awaiting: count,
    average_rating: score,
    five_star_month: count,
    low_month: count,
    sent_to_google_month: count,
  }),
  branches: z.array(branchSchema),
  rows: z.array(feedbackRowSchema),
});
export type CareFeedbackPage = z.infer<typeof feedbackPageSchema>;

export async function fetchCareFeedback(
  query: { view: FeedbackView; branchId: string; search: string; page: number; pageSize: number },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_customer_relationship_feedback_page', {
    target_view: query.view,
    target_branch_id: query.branchId || null,
    target_search: query.search.trim() || null,
    page_number: query.page,
    page_size: query.pageSize,
  });
  return feedbackPageSchema.parse(await readRpc(request, signal));
}

// ------------------------------------------------------------------ settings
const settingsQuestionSchema = z.object({
  id,
  call_type: z.enum(callTypes),
  code: z.string(),
  label: z.string(),
  answer_type: z.enum(['YES_NO', 'RATING', 'TEXT']),
  unhappy_answer: nullableString,
  sort_order: z.coerce.number(),
  active: z.boolean(),
});
export type CareSettingsQuestion = z.infer<typeof settingsQuestionSchema>;

const settingsSchema = z.object({
  version,
  can_edit: z.boolean(),
  day1_after: count,
  day7_after: count,
  day30_after: count,
  urgent_hours: count,
  high_hours: count,
  normal_hours: count,
  low_hours: count,
  low_score: count,
  max_attempts: count,
  first_service_days: count,
  renewal_days_before: count,
  birthday_calls: z.boolean(),
  anniversary_calls: z.boolean(),
  delivery_anniversary_calls: z.boolean(),
  service_calls: z.boolean(),
  renewal_calls: z.boolean(),
  updated_at: nullableString,
  updated_by_name: nullableString,
  questions: z.array(settingsQuestionSchema),
});
export type CustomerRelationshipSettings = z.infer<typeof settingsSchema>;

export async function fetchCustomerRelationshipSettings(signal?: AbortSignal) {
  const request = createClient().rpc('get_customer_relationship_settings');
  return settingsSchema.parse(await readRpc(request, signal));
}

// ------------------------------------------------------------------ performance
const performanceSchema = z.object({
  period: z.object({ from: z.string(), to: z.string() }),
  person: z.object({ id, name: nullableString }),
  is_lead: z.boolean(),
  kpis: z.object({
    calls_made: count,
    calls_done: count,
    reach_rate: score,
    average_score: score,
    nps: score,
    unhappy: count,
    feedback_sent: count,
    cases_open_now: count,
    cases_resolved: count,
    resolved_on_time: score,
    average_hours_to_resolve: score,
    sent_to_department: count,
  }),
  daily: z.array(z.object({ day: z.string(), calls: count, done: count, resolved: count })),
  people: z
    .array(
      z.object({
        user_id: id,
        name: z.string(),
        calls_made: count,
        calls_done: count,
        average_score: score,
        nps: score,
        open_now: count,
        calls_due: count,
        resolved: count,
      }),
    )
    .nullable(),
});
export type CustomerRelationshipPerformance = z.infer<typeof performanceSchema>;

export async function fetchCustomerRelationshipPerformance(
  input: { from: string; to: string; userId: string | null },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_customer_relationship_performance', {
    target_from_date: input.from || null,
    target_to_date: input.to || null,
    target_user_id: input.userId,
    target_timezone: browserTimezone(),
  });
  return performanceSchema.parse(await readRpc(request, signal));
}

// ------------------------------------------------------------------ writes
async function call<T>(name: string, args: Record<string, unknown>, schema: z.ZodType<T>) {
  const { data, error } = await createClient().rpc(name, args);
  if (error) throw error;
  return schema.parse(data);
}
const callResult = z
  .object({
    id,
    status: z.string(),
    version: z.coerce.number(),
    case_id: id.nullable().optional(),
    /** The complaint the call opened went to the department chosen on the form. */
    department_sent: z.boolean().optional(),
  })
  .passthrough();
const caseResult = z
  .object({
    id,
    status: z.string(),
    version: z.coerce.number(),
    case_number: z.string().optional(),
    department_sent: z.boolean().optional(),
  })
  .passthrough();
const bulkResult = z.object({ assigned: count, skipped: count });

export type CallWorkAction =
  'TAKE' | 'RELEASE' | 'ASSIGN' | 'NOTE' | 'RESCHEDULE' | 'SKIP' | 'REOPEN';

export function updateCareCallWork(input: {
  callId: string;
  version: number;
  action: CallWorkAction;
  note?: string | null;
  assignee?: string | null;
  dueOn?: string | null;
}) {
  return call(
    'update_care_call_work',
    {
      target_call_id: input.callId,
      expected_version: input.version,
      target_action: input.action,
      target_note: input.note ?? null,
      target_assignee: input.assignee ?? null,
      target_due_on: input.dueOn ?? null,
    },
    callResult,
  );
}

export function assignCareCalls(input: { callIds: string[]; assignee: string; note?: string }) {
  return call(
    'assign_care_calls',
    {
      target_call_ids: input.callIds,
      target_assignee: input.assignee,
      target_note: input.note ?? null,
    },
    bulkResult,
  );
}

export type ComplaintInput = {
  case_type?: CareCaseType;
  category?: string;
  department?: CareDepartment | null;
  priority?: CareCasePriority;
  subject?: string;
  description?: string;
  channel?: CareCaseChannel;
};

export function recordCareCall(input: {
  callId: string;
  version: number;
  outcome: CareCallOutcome;
  answers?: CareAnswers;
  score?: number | null;
  remarks?: string | null;
  complaint?: ComplaintInput | null;
  callbackOn?: string | null;
}) {
  return call(
    'record_care_call',
    {
      target_call_id: input.callId,
      expected_version: input.version,
      target_outcome: input.outcome,
      target_answers: input.answers ?? {},
      target_score: input.score ?? null,
      target_remarks: input.remarks ?? null,
      target_complaint: input.complaint ?? null,
      target_callback_on: input.callbackOn ?? null,
    },
    callResult,
  );
}

export function sendCareFeedbackLink(input: {
  callId: string;
  version: number;
  channel: FeedbackChannel;
}) {
  return call(
    'send_care_feedback_link',
    {
      target_call_id: input.callId,
      expected_version: input.version,
      target_channel: input.channel,
    },
    callResult.extend({ feedback_id: id, token: z.string() }),
  );
}

export function openCareCase(input: {
  customerId: string;
  bookingId: string | null;
  complaint: ComplaintInput;
  requestId: string;
}) {
  return call(
    'open_care_case',
    {
      target_customer_id: input.customerId,
      target_booking_id: input.bookingId,
      target_case: input.complaint,
      target_request_id: input.requestId,
    },
    caseResult,
  );
}

export type CaseWorkAction =
  'TAKE' | 'RELEASE' | 'ASSIGN' | 'NOTE' | 'FOLLOWUP' | 'PRIORITY' | 'RECALL' | 'REOPEN';

export function updateCareCaseWork(input: {
  caseId: string;
  version: number;
  action: CaseWorkAction;
  note?: string | null;
  assignee?: string | null;
  followupAt?: string | null;
  priority?: string | null;
}) {
  return call(
    'update_care_case_work',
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

export function assignCareCases(input: { caseIds: string[]; assignee: string; note?: string }) {
  return call(
    'assign_care_cases',
    {
      target_case_ids: input.caseIds,
      target_assignee: input.assignee,
      target_note: input.note ?? null,
    },
    bulkResult,
  );
}

export function sendCareCaseToDepartment(input: {
  caseId: string;
  version: number;
  department: CareDepartment;
  note: string;
}) {
  return call(
    'send_care_case_to_department',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_department: input.department,
      target_note: input.note,
    },
    caseResult,
  );
}

export function replyCareCaseDepartment(input: {
  caseId: string;
  version: number;
  reply: string;
  done: boolean;
}) {
  return call(
    'reply_care_case_department',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_reply: input.reply,
      target_done: input.done,
    },
    caseResult,
  );
}

export function resolveCareCase(input: {
  caseId: string;
  version: number;
  resolution: string;
  customerConfirmed: boolean;
  rootCause: RootCause | null;
  correctiveAction: string | null;
}) {
  return call(
    'resolve_care_case',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_resolution: input.resolution,
      target_customer_confirmed: input.customerConfirmed,
      target_root_cause: input.rootCause,
      target_corrective_action: input.correctiveAction,
    },
    caseResult,
  );
}

export function closeCareCase(input: {
  caseId: string;
  version: number;
  reason: string | null;
  rootCause?: RootCause | null;
  correctiveAction?: string | null;
}) {
  return call(
    'close_care_case',
    {
      target_case_id: input.caseId,
      expected_version: input.version,
      target_reason: input.reason,
      target_root_cause: input.rootCause ?? null,
      target_corrective_action: input.correctiveAction ?? null,
    },
    caseResult,
  );
}

export function saveCustomerRelationshipSettings(input: {
  version: number;
  settings: Partial<Omit<CustomerRelationshipSettings, 'version' | 'questions' | 'can_edit'>>;
  questions?: Array<{
    id?: string;
    call_type?: CareCallType;
    label: string;
    answer_type?: 'YES_NO' | 'RATING' | 'TEXT';
    unhappy_answer?: 'YES' | 'NO' | null;
    active?: boolean;
    sort_order?: number;
  }>;
}) {
  return call(
    'save_customer_relationship_settings',
    {
      expected_version: input.version,
      target_settings: input.settings,
      target_questions: input.questions ?? null,
    },
    settingsSchema,
  );
}

// ------------------------------------------------------------------ errors and formatting
const careErrors: Record<string, string> = {
  CUSTOMER_RELATIONSHIP_PERMISSION_REQUIRED: 'Your role cannot use the Customer Relationship desk.',
  CUSTOMER_RELATIONSHIP_LEAD_REQUIRED: 'Only the Customer Relationship Manager can do this.',
  CARE_CALL_NOT_FOUND: 'This call is gone or outside your branches.',
  CARE_CALL_VERSION_CONFLICT: 'Someone changed this call a moment ago. It has been refreshed.',
  CARE_CALL_NOT_YOURS:
    'Take the call first, or ask the Customer Relationship Manager to give it to you.',
  CARE_CALL_ALREADY_TAKEN: 'Someone else took this call a moment ago.',
  CARE_CALL_CLOSED: 'This call is already finished.',
  CARE_CALL_NOT_CLOSED: 'Only a call that could not reach or was skipped can be reopened.',
  INVALID_CARE_CALL_ACTION: 'That action is not allowed here.',
  INVALID_CARE_CALL_DATE: 'Pick a day from today up to 60 days ahead.',
  INVALID_CARE_CALL_OUTCOME: 'Check the outcome, the score (1–10) and the call-back day.',
  CARE_CALL_ANSWERS_REQUIRED: 'Answer every question before saving the call.',
  CARE_CALL_SCORE_REQUIRED: 'Give the customer’s score from 1 to 10.',
  CARE_ASSIGNEE_INVALID: 'That person does not work the Customer Relationship desk in this branch.',
  CARE_REASON_REQUIRED: 'Give a reason (at least a few words).',
  CARE_NOTE_REQUIRED: 'Write the note first.',
  CARE_FEEDBACK_NEEDS_DELIVERY: 'The feedback link goes out on the calls after delivery.',
  FEEDBACK_ALREADY_COMPLETED: 'The customer has already filled in the feedback form.',
  INVALID_FEEDBACK_CHANNEL: 'Pick how the link goes out.',
  CUSTOMER_CARE_CASE_NOT_FOUND: 'This case is gone or outside your branches.',
  CUSTOMER_CARE_VERSION_CONFLICT: 'Someone changed this case a moment ago. It has been refreshed.',
  CUSTOMER_CARE_CASE_NOT_YOURS:
    'Take the case first, or ask the Customer Relationship Manager to give it to you.',
  CUSTOMER_CARE_CASE_ALREADY_TAKEN: 'Someone else took this case a moment ago.',
  CUSTOMER_CARE_CASE_CLOSED: 'The case is closed. Reopen it first.',
  CUSTOMER_CARE_CASE_NOT_CLOSED: 'Only a resolved or closed case can be reopened.',
  CUSTOMER_CARE_NOT_WITH_DEPARTMENT: 'The case is not with a department any more.',
  CUSTOMER_CARE_ALREADY_WITH_DEPARTMENT: 'The case is already with a department.',
  CUSTOMER_CARE_STILL_WITH_DEPARTMENT:
    'The department has not answered yet. Call it back to the desk first.',
  CUSTOMER_CARE_CUSTOMER_NOT_SATISFIED:
    'Resolve only once the customer says they are satisfied. Keep working the case, or ask the Manager to close it.',
  INVALID_CUSTOMER_CARE_ACTION: 'That action is not allowed here.',
  INVALID_CUSTOMER_CARE_FOLLOWUP: 'Pick a follow-up within the next 90 days.',
  INVALID_CUSTOMER_CARE_INPUT:
    'Check the case: a subject (3–180 characters), what happened (at least a few words) and the type.',
  INVALID_CUSTOMER_CARE_RESOLUTION: 'Write what was done (at least a few words).',
  CUSTOMER_CARE_NEEDS_BOOKING: 'Pick the customer’s booking: the case is tied to their car.',
  CUSTOMER_CARE_BOOKING_NOT_FOUND: 'That booking is gone or not this customer’s.',
  CUSTOMER_CARE_SCOPE_DENIED: 'That customer is outside your branches.',
  CUSTOMER_NOT_FOUND: 'That customer is gone or outside your branches.',
  INVALID_CARE_DEPARTMENT_REQUEST: 'Pick the department and tell them what to do (a few words).',
  CARE_DEPARTMENT_HAS_NO_MANAGER:
    'That department has no manager in this branch. Ask the Client Admin to add one.',
  INVALID_CARE_DEPARTMENT_REPLY: 'Write your reply (at least a few words).',
  INVALID_CUSTOMER_RELATIONSHIP_SETTINGS:
    'Check the settings: days, hours and the score must be sensible numbers; questions 3–200 characters.',
  CUSTOMER_RELATIONSHIP_SETTINGS_CONFLICT:
    'The settings were changed a moment ago. They have been refreshed.',
  INVALID_CUSTOMER_RELATIONSHIP_PERIOD: 'Pick a period of up to 400 days.',
  USE_CUSTOMER_RELATIONSHIP_DESK: 'Customer cases are worked on the Customer Relationship desk.',
  BRANCH_ACCESS_REQUIRED: 'That branch is outside your access.',
  REPORT_EXPORT_PERMISSION_REQUIRED: 'Your role cannot export this report.',
};

export function careErrorText(error: unknown) {
  const message = (error as { message?: string } | null)?.message ?? '';
  return careErrors[message] ?? 'That did not work. Refresh and try again.';
}

export function isCareConflict(error: unknown) {
  const message = (error as { message?: string } | null)?.message ?? '';
  return (
    message.endsWith('VERSION_CONFLICT') ||
    message.endsWith('ALREADY_TAKEN') ||
    message === 'CUSTOMER_RELATIONSHIP_SETTINGS_CONFLICT'
  );
}

export function browserTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata';
  } catch {
    return 'Asia/Kolkata';
  }
}

/** Score out of 10 as the CSI percent the dashboard shows (8.4 → 84%). */
export function csiPercent(value: number | null | undefined) {
  return value == null ? null : Math.round(value * 10);
}
