import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { readRpc } from '@/lib/supabase/read-rpc';

// The Accessories desk (owner plan 2026-12-17, docs/accessories/README.md): reads and writes go
// through the accessories RPCs only. Sales picks items or a pack for the model on the quotation and
// the booking copies them onto one fitting job; the desk reserves parts, orders what is short from
// a supplier, fits, checks and hands the car to Delivery. Items added after booking raise what the
// customer owes. Counter sales are sold from branch stock. Above the Executive's discount limit,
// returns of fitted items, supplier orders and the catalogue are the Accessories Manager's.

const count = z.coerce.number().int().nonnegative();
const money = z.coerce.number();
const nullableMoney = z.coerce.number().nullable();
const nullableString = z.string().nullable();
const id = z.string().min(1);
const version = z.coerce.number().int().nonnegative();
const branchSchema = z.object({ id, name: z.string() });

// ------------------------------------------------------------------ fitting jobs
export const jobStages = ['WAITING', 'READY', 'FITTING', 'QC', 'DONE', 'CANCELLED'] as const;
export type JobStage = (typeof jobStages)[number];
export const jobStageLabels: Record<JobStage, string> = {
  WAITING: 'Waiting',
  READY: 'Ready to fit',
  FITTING: 'Fitting',
  QC: 'Quality check',
  DONE: 'Done',
  CANCELLED: 'Cancelled',
};
export const jobStageVariant: Record<
  JobStage,
  'warning' | 'info' | 'success' | 'secondary' | 'violet' | 'orange' | 'teal'
> = {
  WAITING: 'warning',
  READY: 'teal',
  FITTING: 'orange',
  QC: 'violet',
  DONE: 'success',
  CANCELLED: 'secondary',
};
export const blockerLabels: Record<string, string> = {
  CAR: 'Car not allocated',
  PARTS: 'Parts short',
  APPROVAL: 'Discount to approve',
};

export const jobViews = [
  'MINE',
  'UNTAKEN',
  'WAITING',
  'READY',
  'FITTING',
  'QC',
  'DONE',
  'CANCELLED',
  'ALL',
] as const;
export type JobView = (typeof jobViews)[number] | 'OPEN';
export const jobViewLabels: Record<(typeof jobViews)[number], string> = {
  MINE: 'My jobs',
  UNTAKEN: 'Not taken',
  WAITING: 'Waiting',
  READY: 'Ready',
  FITTING: 'Fitting',
  QC: 'Quality check',
  DONE: 'Done',
  CANCELLED: 'Cancelled',
  ALL: 'All',
};
export const jobSorts = ['due:asc', 'updated:desc', 'created:desc'] as const;
export type JobSort = (typeof jobSorts)[number];
export const jobSortLabels: Record<JobSort, string> = {
  'due:asc': 'Due soonest',
  'updated:desc': 'Recently updated',
  'created:desc': 'Newest',
};

const jobRowSchema = z.object({
  id,
  version,
  job_number: z.string(),
  stage: z.enum(jobStages),
  blockers: z.array(z.string()),
  branch_id: id,
  branch_name: nullableString,
  booking_id: id.nullable(),
  booking_number: nullableString,
  counter_sale_id: id.nullable(),
  sale_number: nullableString,
  customer_id: id.nullable(),
  customer_name: nullableString,
  customer_phone: nullableString,
  vehicle: nullableString,
  consultant_name: nullableString,
  expected_delivery_date: nullableString,
  due_on: nullableString,
  overdue: z.boolean(),
  items_total: count,
  items_fitted: count,
  value: money,
  assigned_user_id: id.nullable(),
  assigned_user_name: nullableString,
  fitter_name: nullableString,
  qc_fail_count: count,
  completed_at: nullableString,
  close_reason: nullableString,
  created_at: z.string(),
  last_activity_at: z.string(),
});
export type JobRow = z.infer<typeof jobRowSchema>;

const jobPageSchema = z.object({
  total: count,
  view_counts: z.record(z.string(), count),
  kpis: z.object({
    open: count,
    waiting_car: count,
    waiting_parts: count,
    waiting_approval: count,
    ready: count,
    in_qc: count,
    due_soon: count,
    overdue: count,
  }),
  is_lead: z.boolean(),
  viewer_id: id,
  branches: z.array(branchSchema),
  rows: z.array(jobRowSchema),
});
export type JobPage = z.infer<typeof jobPageSchema>;

export type JobQuery = {
  view: JobView;
  branchId: string;
  assignee: string;
  search: string;
  sort: JobSort;
  page: number;
  pageSize: number;
};

export async function fetchAccessoryJobs(query: JobQuery, signal?: AbortSignal) {
  const request = createClient().rpc('get_accessory_jobs_page', {
    target_view: query.view,
    target_branch_id: query.branchId || null,
    target_assignee: query.assignee || null,
    target_search: query.search.trim() || null,
    target_sort: query.sort,
    page_number: query.page,
    page_size: query.pageSize,
  });
  return jobPageSchema.parse(await readRpc(request, signal));
}

export const itemStatuses = ['ORDERED', 'ALLOCATED', 'FITTED', 'CANCELLED'] as const;
export type ItemStatus = (typeof itemStatuses)[number];
export const itemStatusLabels: Record<ItemStatus, string> = {
  ORDERED: 'To reserve',
  ALLOCATED: 'Reserved',
  FITTED: 'Fitted',
  CANCELLED: 'Removed',
};
export const approvalLabels: Record<string, string> = {
  NOT_NEEDED: '',
  PENDING: 'Waiting for the Manager',
  APPROVED: 'Approved',
  DECLINED: 'Declined',
};

const jobItemSchema = z.object({
  id,
  version,
  accessory_id: id,
  name: z.string(),
  part_number: z.string(),
  category: z.string(),
  image_object_file_id: id.nullable(),
  quantity: count,
  mrp: money,
  unit_price: money,
  discount: nullableMoney,
  line_total: money,
  // Free at the booking's showroom when it was added (owner decision 2026-12-18).
  free_offer: z.boolean().default(false),
  status: z.enum(itemStatuses),
  source: z.enum(['QUOTATION', 'DESK']),
  pack_id: id.nullable(),
  pack_name: nullableString,
  approval_status: z.enum(['NOT_NEEDED', 'PENDING', 'APPROVED', 'DECLINED']),
  approved_by_name: nullableString,
  added_by_name: nullableString,
  note: nullableString,
  available: z.coerce.number().int(),
  fitted_at: nullableString,
  return_requested_at: nullableString,
  return_reason: nullableString,
  returned_at: nullableString,
  cancelled_at: nullableString,
});
export type JobItem = z.infer<typeof jobItemSchema>;

const countsSchema = z.object({
  total: count,
  fitted: count,
  reserved: count,
  ordered: count,
  pending_approval: count,
  value: money,
});
const fileSchema = z.object({ id, name: nullableString, mime_type: nullableString });
const eventSchema = z.object({
  id,
  event: z.string(),
  note: nullableString,
  metadata: z.record(z.string(), z.unknown()).nullable(),
  actor_name: nullableString,
  created_at: z.string(),
});
export type AccessoryEvent = z.infer<typeof eventSchema>;
const saleLineSchema = z.object({
  id,
  accessory_id: id,
  name: z.string(),
  part_number: z.string(),
  category: z.string(),
  quantity: count,
  mrp: money,
  unit_price: money,
  line_total: money,
});
export type SaleLine = z.infer<typeof saleLineSchema>;

const jobDetailSchema = z.object({
  id,
  version,
  job_number: z.string(),
  stage: z.enum(jobStages),
  raw_stage: z.enum(['OPEN', 'FITTING', 'QC', 'DONE', 'CANCELLED']),
  blockers: z.array(z.string()),
  counts: countsSchema,
  branch_id: id,
  branch_name: nullableString,
  due_on: nullableString,
  assigned_user_id: id.nullable(),
  assigned_user_name: nullableString,
  claimed_at: nullableString,
  fitter_name: nullableString,
  started_at: nullableString,
  fitted_at: nullableString,
  qc_results: z.record(z.string(), z.unknown()).nullable(),
  qc_note: nullableString,
  qc_fail_count: count,
  qc_by_name: nullableString,
  qc_passed_at: nullableString,
  qc_items: z.array(z.string()),
  before_photos: z.array(fileSchema),
  after_photos: z.array(fileSchema),
  sales_note: nullableString,
  completed_at: nullableString,
  cancelled_at: nullableString,
  close_reason: nullableString,
  created_at: z.string(),
  last_activity_at: z.string(),
  customer: z.object({ id, name: z.string(), phone: nullableString }).nullable(),
  booking: z
    .object({
      id,
      booking_number: z.string(),
      status: z.string(),
      expected_delivery_date: nullableString,
      consultant_name: nullableString,
      vehicle: nullableString,
      model_id: id.nullable(),
      car: z
        .object({
          stock_unit_id: id.nullable().optional(),
          vin: nullableString.optional(),
          chassis_number: nullableString.optional(),
          color: nullableString.optional(),
        })
        .passthrough()
        .nullable(),
      addons: money,
      payment: z
        .object({ payable: money, paid: money, balance: money, status: z.string() })
        .passthrough(),
    })
    .nullable(),
  sale: z
    .object({
      id,
      sale_number: z.string(),
      status: z.string(),
      total: money,
      fitting_on: nullableString,
      walk_in_name: nullableString,
      walk_in_phone: nullableString,
      lines: z.array(saleLineSchema),
    })
    .nullable(),
  items: z.array(jobItemSchema),
  events: z.array(eventSchema),
  discount_limit_pct: money,
  can_work: z.boolean(),
  is_lead: z.boolean(),
  viewer_id: id,
});
export type JobDetail = z.infer<typeof jobDetailSchema>;

export async function fetchAccessoryJob(jobId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_accessory_job_detail', { target_job_id: jobId });
  return jobDetailSchema.parse(await readRpc(request, signal));
}

const assigneeSchema = z.object({ id, name: z.string(), role: nullableString, open_jobs: count });
export type AccessoryAssignee = z.infer<typeof assigneeSchema>;

export async function fetchAccessoryAssignees(branchId: string | null, signal?: AbortSignal) {
  const request = createClient().rpc('get_accessory_assignees', {
    target_branch_id: branchId || null,
  });
  return z.array(assigneeSchema).parse((await readRpc(request, signal)) ?? []);
}

// ------------------------------------------------------------------ the booking's card
const gateSchema = z.object({
  ok: z.boolean(),
  detail: z.string(),
  job_id: id.nullable().optional(),
});
const bookingCardSchema = z.object({
  booking_id: id,
  booking_number: z.string(),
  gate: gateSchema,
  addons: money,
  job: z
    .object({
      id,
      job_number: z.string(),
      stage: z.enum(jobStages),
      blockers: z.array(z.string()),
      due_on: nullableString,
      completed_at: nullableString,
      sales_note: nullableString,
      assigned_user_name: nullableString,
      counts: countsSchema,
    })
    .nullable(),
  items: z.array(jobItemSchema),
  can_request: z.boolean(),
  can_work: z.boolean(),
});
export type BookingAccessoriesCard = z.infer<typeof bookingCardSchema>;

export async function fetchBookingAccessoriesCard(bookingId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_booking_accessories_card', {
    target_booking_id: bookingId,
  });
  return bookingCardSchema.parse(await readRpc(request, signal));
}

export async function fetchCustomerAccessoriesCards(customerId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_customer_accessories_cards', {
    target_customer_id: customerId,
  });
  return z.array(bookingCardSchema).parse((await readRpc(request, signal)) ?? []);
}

// ------------------------------------------------------------------ free items
/** What a customer at one showroom pays for an item today (owner decision 2026-12-18). */
export const freeStateSchema = z.object({
  free: z.boolean(),
  free_until: nullableString,
  source: z.enum(['ALL', 'BRANCH']).nullable(),
});
export type FreeState = z.infer<typeof freeStateSchema>;

const freeSettingSchema = z.object({
  is_free: z.boolean(),
  free_until: nullableString,
  reason: nullableString,
  updated_at: nullableString,
  set_by_name: nullableString,
});
export type FreeSetting = z.infer<typeof freeSettingSchema>;

const freeSettingsSchema = z.object({
  accessory_id: id,
  name: z.string(),
  price: money,
  can_edit: z.boolean(),
  can_set_all: z.boolean(),
  head_office: freeSettingSchema.nullable(),
  showrooms: z.array(
    z.object({
      branch_id: id,
      branch_name: z.string(),
      own: freeSettingSchema.nullable(),
      today: freeStateSchema,
    }),
  ),
});
export type FreeSettings = z.infer<typeof freeSettingsSchema>;

export async function fetchAccessoryFreeSettings(accessoryId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_accessory_free_settings', {
    target_accessory_id: accessoryId,
  });
  return freeSettingsSchema.parse(await readRpc(request, signal));
}

export type FreeScope = 'ALL' | 'SELECTED' | 'ONE';

/** isFree null clears the setting for those showrooms, so they follow head office again. */
export function setAccessoryFree(input: {
  accessoryId: string;
  isFree: boolean | null;
  scope: FreeScope;
  branchIds: string[];
  freeUntil: string | null;
  reason: string;
}) {
  return call(
    'set_accessory_free',
    {
      target_accessory_id: input.accessoryId,
      target_is_free: input.isFree,
      target_scope: input.scope,
      target_branch_ids: input.scope === 'ALL' ? [] : input.branchIds,
      target_free_until: input.isFree ? input.freeUntil : null,
      target_reason: input.reason.trim() || null,
    },
    freeSettingsSchema,
  );
}

// ------------------------------------------------------------------ quotation picker
const pickerSchema = z.object({
  model_id: id.nullable(),
  model_name: nullableString,
  packs: z.array(
    z.object({
      id,
      name: z.string(),
      price: money,
      mrp_total: money,
      items: z.array(
        z.object({ accessory_id: id, name: z.string(), quantity: count, price: money }),
      ),
    }),
  ),
  items: z.array(
    z.object({
      id,
      name: z.string(),
      part_number: z.string(),
      category: z.string(),
      price: money,
      oem: z.boolean(),
      image_object_file_id: id.nullable(),
      available: z.coerce.number().int(),
      free: freeStateSchema.optional(),
    }),
  ),
});
export type AccessoryPicker = z.infer<typeof pickerSchema>;

export async function fetchAccessoryPicker(
  query: { model: string | null; modelId: string | null; branchId: string | null; search: string },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_accessory_picker', {
    target_model: query.model || null,
    target_model_id: query.modelId || null,
    target_branch_id: query.branchId || null,
    target_search: query.search.trim() || null,
  });
  return pickerSchema.parse(await readRpc(request, signal));
}

// ------------------------------------------------------------------ counter sales
export const saleViews = ['TODAY', 'MONTH', 'PENDING', 'CANCELLED', 'ALL'] as const;
export type SaleView = (typeof saleViews)[number];
export const saleViewLabels: Record<SaleView, string> = {
  TODAY: 'Today',
  MONTH: 'This month',
  PENDING: 'To approve',
  CANCELLED: 'Cancelled',
  ALL: 'All',
};
export const saleStatusLabels: Record<string, string> = {
  PENDING_APPROVAL: 'Waiting for the Manager',
  COMPLETED: 'Sold',
  CANCELLED: 'Cancelled',
};
export const paymentModes = ['CASH', 'UPI', 'CARD', 'BANK_TRANSFER', 'CHEQUE', 'OTHER'] as const;
export type PaymentMode = (typeof paymentModes)[number];
export const paymentModeLabels: Record<PaymentMode, string> = {
  CASH: 'Cash',
  UPI: 'UPI',
  CARD: 'Card',
  BANK_TRANSFER: 'Bank transfer',
  CHEQUE: 'Cheque',
  OTHER: 'Other',
};

const saleJobSchema = z.object({ id, job_number: z.string(), stage: z.enum(jobStages) }).nullable();
const saleRowSchema = z.object({
  id,
  version,
  sale_number: z.string(),
  status: z.enum(['PENDING_APPROVAL', 'COMPLETED', 'CANCELLED']),
  branch_id: id,
  branch_name: nullableString,
  customer_id: id.nullable(),
  customer_name: nullableString,
  customer_phone: nullableString,
  walk_in: z.boolean(),
  items: nullableString,
  mrp_total: money,
  discount: money,
  total: money,
  payment_mode: z.enum(paymentModes),
  dms_bill_number: nullableString,
  needs_fitting: z.boolean(),
  job: saleJobSchema,
  sold_by_name: nullableString,
  sold_at: z.string(),
  cancel_reason: nullableString,
});
export type SaleRow = z.infer<typeof saleRowSchema>;

const salePageSchema = z.object({
  total: count,
  view_counts: z.record(z.string(), count),
  kpis: z.object({
    today_value: money,
    month_value: money,
    month_count: count,
    average_bill: money,
    pending: count,
  }),
  is_lead: z.boolean(),
  branches: z.array(branchSchema),
  rows: z.array(saleRowSchema),
});

export async function fetchCounterSales(
  query: { view: SaleView; branchId: string; search: string; page: number; pageSize: number },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_accessory_counter_sales_page', {
    target_view: query.view,
    target_branch_id: query.branchId || null,
    target_search: query.search.trim() || null,
    page_number: query.page,
    page_size: query.pageSize,
  });
  return salePageSchema.parse(await readRpc(request, signal));
}

const saleDetailSchema = z.object({
  id,
  version,
  sale_number: z.string(),
  status: z.enum(['PENDING_APPROVAL', 'COMPLETED', 'CANCELLED']),
  branch_id: id,
  branch_name: nullableString,
  customer: z.object({ id, name: z.string(), phone: nullableString }).nullable(),
  walk_in_name: nullableString,
  walk_in_phone: nullableString,
  mrp_total: money,
  discount: money,
  total: money,
  discount_pct: money,
  payment_mode: z.enum(paymentModes),
  payment_reference: nullableString,
  dms_bill_number: nullableString,
  needs_fitting: z.boolean(),
  fitting_on: nullableString,
  note: nullableString,
  sold_by_name: nullableString,
  sold_at: z.string(),
  approved_by_name: nullableString,
  approved_at: nullableString,
  cancelled_by_name: nullableString,
  cancelled_at: nullableString,
  cancel_reason: nullableString,
  lines: z.array(saleLineSchema),
  job: saleJobSchema,
  events: z.array(eventSchema),
  is_lead: z.boolean(),
});
export type SaleDetail = z.infer<typeof saleDetailSchema>;

export async function fetchCounterSale(saleId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_accessory_counter_sale_detail', {
    target_sale_id: saleId,
  });
  return saleDetailSchema.parse(await readRpc(request, signal));
}

const customerHitSchema = z.object({
  id,
  name: z.string(),
  phone: nullableString,
  last_booking: nullableString,
});
export type CustomerHit = z.infer<typeof customerHitSchema>;

export async function searchAccessoryCustomers(search: string, signal?: AbortSignal) {
  const request = createClient().rpc('search_accessory_customers', { target_search: search });
  return z.array(customerHitSchema).parse((await readRpc(request, signal)) ?? []);
}

// ------------------------------------------------------------------ supplier orders
export const orderViews = [
  'OPEN',
  'DRAFT',
  'SUBMITTED',
  'PLACED',
  'RECEIVED',
  'CANCELLED',
  'ALL',
] as const;
export type OrderView = (typeof orderViews)[number];
export const orderViewLabels: Record<OrderView, string> = {
  OPEN: 'Open',
  DRAFT: 'Drafts',
  SUBMITTED: 'To place',
  PLACED: 'On order',
  RECEIVED: 'Received',
  CANCELLED: 'Cancelled',
  ALL: 'All',
};
export const orderStatuses = [
  'DRAFT',
  'SUBMITTED',
  'PLACED',
  'PARTLY_RECEIVED',
  'RECEIVED',
  'CANCELLED',
] as const;
export type OrderStatus = (typeof orderStatuses)[number];
export const orderStatusLabels: Record<OrderStatus, string> = {
  DRAFT: 'Draft',
  SUBMITTED: 'To place',
  PLACED: 'Placed',
  PARTLY_RECEIVED: 'Partly received',
  RECEIVED: 'Received',
  CANCELLED: 'Cancelled',
};
export const orderStatusVariant: Record<
  OrderStatus,
  'warning' | 'info' | 'success' | 'secondary' | 'violet' | 'orange'
> = {
  DRAFT: 'secondary',
  SUBMITTED: 'warning',
  PLACED: 'info',
  PARTLY_RECEIVED: 'orange',
  RECEIVED: 'success',
  CANCELLED: 'secondary',
};

const orderRowSchema = z.object({
  id,
  version,
  po_number: z.string(),
  status: z.enum(orderStatuses),
  branch_id: id,
  branch_name: nullableString,
  supplier_id: id,
  supplier_name: z.string(),
  lines: count,
  units: count,
  units_received: count,
  total_amount: money,
  expected_on: nullableString,
  overdue: z.boolean(),
  created_by_name: nullableString,
  created_at: z.string(),
  placed_at: nullableString,
  received_at: nullableString,
});
export type OrderRow = z.infer<typeof orderRowSchema>;

const orderPageSchema = z.object({
  total: count,
  view_counts: z.record(z.string(), count),
  kpis: z.object({
    drafts: count,
    to_approve: count,
    on_order: count,
    on_order_value: money,
    overdue: count,
    received_month: count,
  }),
  is_lead: z.boolean(),
  branches: z.array(branchSchema),
  rows: z.array(orderRowSchema),
});

export async function fetchAccessoryOrders(
  query: { view: OrderView; branchId: string; search: string; page: number; pageSize: number },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_accessory_orders_page', {
    target_view: query.view,
    target_branch_id: query.branchId || null,
    target_search: query.search.trim() || null,
    page_number: query.page,
    page_size: query.pageSize,
  });
  return orderPageSchema.parse(await readRpc(request, signal));
}

const orderDetailSchema = z.object({
  id,
  version,
  po_number: z.string(),
  status: z.enum(orderStatuses),
  branch_id: id,
  branch_name: nullableString,
  supplier: z.object({
    id,
    name: z.string(),
    gstin: nullableString,
    contact_name: nullableString,
    phone: nullableString,
    email: nullableString,
    lead_days: count,
  }),
  expected_on: nullableString,
  note: nullableString,
  total_amount: money,
  created_by_name: nullableString,
  created_at: z.string(),
  submitted_by_name: nullableString,
  submitted_at: nullableString,
  placed_by_name: nullableString,
  placed_at: nullableString,
  received_at: nullableString,
  cancelled_by_name: nullableString,
  cancelled_at: nullableString,
  cancel_reason: nullableString,
  lines: z.array(
    z.object({
      id,
      accessory_id: id,
      name: z.string(),
      part_number: z.string(),
      quantity: count,
      unit_cost: money,
      line_total: money,
      received_quantity: count,
      in_stock: z.coerce.number().int(),
    }),
  ),
  events: z.array(eventSchema),
  is_lead: z.boolean(),
});
export type OrderDetail = z.infer<typeof orderDetailSchema>;

export async function fetchAccessoryOrder(orderId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_accessory_order_detail', { target_order_id: orderId });
  return orderDetailSchema.parse(await readRpc(request, signal));
}

const supplierSchema = z.object({
  id,
  version,
  name: z.string(),
  gstin: nullableString,
  contact_name: nullableString,
  phone: nullableString,
  email: nullableString,
  lead_days: count,
  active: z.boolean(),
  open_orders: count,
  last_order_at: nullableString,
});
export type Supplier = z.infer<typeof supplierSchema>;

export async function fetchAccessorySuppliers(includeInactive: boolean, signal?: AbortSignal) {
  const request = createClient().rpc('get_accessory_suppliers', {
    include_inactive: includeInactive,
  });
  return z
    .object({ is_lead: z.boolean(), rows: z.array(supplierSchema) })
    .parse(await readRpc(request, signal));
}

const suggestionSchema = z.object({
  accessory_id: id,
  name: z.string(),
  part_number: z.string(),
  category: z.string(),
  in_stock: z.coerce.number().int(),
  reorder_level: count,
  available: z.coerce.number().int(),
  short_for_jobs: count,
  suggested_quantity: count,
  unit_cost: money,
});
export type ReorderSuggestion = z.infer<typeof suggestionSchema>;

export async function fetchReorderSuggestions(branchId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_accessory_reorder_suggestions', {
    target_branch_id: branchId,
  });
  return z.array(suggestionSchema).parse((await readRpc(request, signal)) ?? []);
}

// ------------------------------------------------------------------ catalogue, packs, settings
const modelSchema = z.object({ id, name: z.string() });
const catalogueRowSchema = z.object({
  id,
  name: z.string(),
  part_number: z.string(),
  category: z.string(),
  price: money,
  cost_price: nullableMoney,
  hsn_code: nullableString,
  description: nullableString,
  oem: z.boolean(),
  active: z.boolean(),
  stock_quantity: z.coerce.number().int(),
  image_object_file_id: id.nullable(),
  margin_pct: nullableMoney,
  fits: z.array(modelSchema),
  updated_at: nullableString,
  free: z
    .object({
      head_office: z.object({ is_free: z.boolean(), free_until: nullableString }).nullable(),
      free_showrooms: count,
      paid_showrooms: count,
    })
    .optional(),
});
export type CatalogueRow = z.infer<typeof catalogueRowSchema>;

const cataloguePageSchema = z.object({
  total: count,
  kpis: z.object({ items: count, active: count, packs: count, stock_value: money }),
  can_edit: z.boolean(),
  models: z.array(modelSchema),
  rows: z.array(catalogueRowSchema),
});

export async function fetchAccessoryCatalogue(
  query: { category: string; search: string; modelId: string; page: number; pageSize: number },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_accessory_catalogue_page', {
    target_category: query.category || null,
    target_search: query.search.trim() || null,
    target_model_id: query.modelId || null,
    include_inactive: true,
    page_number: query.page,
    page_size: query.pageSize,
  });
  return cataloguePageSchema.parse(await readRpc(request, signal));
}

const packSchema = z.object({
  id,
  version,
  name: z.string(),
  model_id: id,
  model_name: z.string(),
  price: money,
  active: z.boolean(),
  mrp_total: money,
  items: z.array(
    z.object({
      accessory_id: id,
      name: z.string(),
      part_number: z.string(),
      quantity: count,
      price: money,
    }),
  ),
  sold_month: count,
});
export type AccessoryPack = z.infer<typeof packSchema>;

export async function fetchAccessoryPacks(modelId: string | null, signal?: AbortSignal) {
  const request = createClient().rpc('get_accessory_packs', { target_model_id: modelId || null });
  return z
    .object({ can_edit: z.boolean(), rows: z.array(packSchema) })
    .parse(await readRpc(request, signal));
}

const settingsSchema = z.object({
  executive_discount_limit_pct: money,
  qc_items: z.array(z.string()),
  reorder_alerts: z.boolean(),
  due_days_before_delivery: count,
  version,
  updated_at: nullableString,
  updated_by_name: nullableString,
  can_edit: z.boolean(),
});
export type AccessoriesSettings = z.infer<typeof settingsSchema>;

export async function fetchAccessoriesSettings(signal?: AbortSignal) {
  return settingsSchema.parse(
    await readRpc(createClient().rpc('get_accessories_settings'), signal),
  );
}

// ------------------------------------------------------------------ dashboard and performance
const dashboardSchema = z.object({
  kpis: z.object({
    jobs_open: count,
    waiting_car: count,
    waiting_parts: count,
    waiting_approval: count,
    ready: count,
    in_qc: count,
    fitted_week: count,
    due_soon: count,
    overdue: count,
    sales_month: money,
    booking_sales_month: money,
    counter_sales_month: money,
    counter_count_month: count,
    delivered_month: count,
    per_car: money,
    low_stock: count,
    orders_to_approve: count,
    sales_to_approve: count,
    returns_to_approve: count,
  }),
  attention: z.array(
    z.object({
      rank: count,
      kind: z.enum(['APPROVAL', 'OVERDUE', 'QC', 'READY', 'ORDER', 'SALE']),
      label: z.string(),
      due_on: nullableString,
      job_id: id.optional(),
      job_number: z.string().optional(),
      order_id: id.optional(),
      po_number: z.string().optional(),
      sale_id: id.optional(),
      sale_number: z.string().optional(),
    }),
  ),
  sales_by_week: z.array(z.object({ week: z.string(), booking: money, counter: money })),
  by_category: z.array(z.object({ category: z.string(), value: money })),
  top_items: z.array(z.object({ name: z.string(), units: count, value: money })),
  team: z
    .array(z.object({ id, name: z.string(), open_jobs: count, fitted_month: count }))
    .nullable(),
  per_car_by_consultant: z
    .array(z.object({ name: z.string(), delivered: count, value: money, per_car: money }))
    .nullable(),
  is_lead: z.boolean(),
  branches: z.array(branchSchema),
});
export type AccessoriesDashboard = z.infer<typeof dashboardSchema>;

export async function fetchAccessoriesDashboard(branchId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_accessories_dashboard', {
    target_branch_id: branchId || null,
  });
  return dashboardSchema.parse(await readRpc(request, signal));
}

const performanceSchema = z.object({
  period: z.object({ from: z.string(), to: z.string() }),
  person: z.object({ id, name: nullableString }),
  is_lead: z.boolean(),
  kpis: z.object({
    jobs_done: count,
    on_time: nullableMoney,
    qc_first_time: nullableMoney,
    items_fitted: count,
    average_hours_to_fit: nullableMoney,
    counter_sales: count,
    counter_sales_value: money,
    added_value: money,
    jobs_open_now: count,
  }),
  daily: z.array(z.object({ day: z.string(), jobs: count, sales: money })),
  people: z
    .array(
      z.object({
        user_id: id,
        name: z.string(),
        jobs_done: count,
        on_time: nullableMoney,
        qc_fails: count,
        counter_sales_value: money,
        added_value: money,
        open_now: count,
      }),
    )
    .nullable(),
});
export type AccessoriesPerformance = z.infer<typeof performanceSchema>;

export async function fetchAccessoriesPerformance(
  query: { from: string; to: string; userId: string | null; timezone: string },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_accessories_performance', {
    target_from_date: query.from,
    target_to_date: query.to,
    target_user_id: query.userId || null,
    target_timezone: query.timezone,
  });
  return performanceSchema.parse(await readRpc(request, signal));
}

// ------------------------------------------------------------------ writes
async function call<T>(name: string, args: Record<string, unknown>, schema: z.ZodType<T>) {
  const { data, error } = await createClient().rpc(name, args);
  if (error) throw error;
  return schema.parse(data);
}
const jobResult = z
  .object({ id, version, job_number: z.string(), stage: z.enum(jobStages) })
  .passthrough();
const recordResult = z.object({ id, version, status: z.string() }).passthrough();

export type JobWorkAction = 'TAKE' | 'RELEASE' | 'ASSIGN' | 'NOTE';

export function updateAccessoryJobWork(input: {
  jobId: string;
  version: number;
  action: JobWorkAction;
  note?: string | null;
  assignee?: string | null;
}) {
  return call(
    'update_accessory_job_work',
    {
      target_job_id: input.jobId,
      expected_version: input.version,
      target_action: input.action,
      target_note: input.note ?? null,
      target_assignee: input.assignee ?? null,
    },
    jobResult,
  );
}

export function assignAccessoryJobs(input: { jobIds: string[]; assignee: string; note?: string }) {
  return call(
    'assign_accessory_jobs',
    {
      target_job_ids: input.jobIds,
      target_assignee: input.assignee,
      target_note: input.note?.trim() || null,
    },
    z.object({ assigned: count, skipped: count }),
  );
}

export function reserveAccessoryParts(input: { jobId: string; version: number }) {
  return call(
    'reserve_accessory_parts',
    { target_job_id: input.jobId, expected_version: input.version },
    jobResult.extend({ reserved: count, short: count }),
  );
}

export function addAccessoryJobItem(input: {
  bookingId: string;
  accessoryId: string;
  quantity: number;
  unitPrice: number;
  note: string | null;
  requestId: string;
}) {
  return call(
    'add_accessory_job_item',
    {
      target_booking_id: input.bookingId,
      target_accessory_id: input.accessoryId,
      target_quantity: input.quantity,
      target_unit_price: input.unitPrice,
      target_note: input.note,
      target_request_id: input.requestId,
    },
    jobResult.extend({
      item_id: id.optional(),
      approval: z.string().optional(),
      replayed: z.boolean(),
    }),
  );
}

export function decideAccessoryItem(input: {
  itemId: string;
  version: number;
  approve: boolean;
  note: string | null;
}) {
  return call(
    'decide_accessory_item',
    {
      target_item_id: input.itemId,
      expected_version: input.version,
      target_approve: input.approve,
      target_note: input.note,
    },
    jobResult,
  );
}

export function removeAccessoryJobItem(input: { itemId: string; version: number; reason: string }) {
  return call(
    'remove_accessory_job_item',
    { target_item_id: input.itemId, expected_version: input.version, target_reason: input.reason },
    jobResult,
  );
}

export function decideAccessoryReturn(input: {
  itemId: string;
  version: number;
  approve: boolean;
  note: string | null;
}) {
  return call(
    'decide_accessory_return',
    {
      target_item_id: input.itemId,
      expected_version: input.version,
      target_approve: input.approve,
      target_note: input.note,
    },
    jobResult,
  );
}

export function startAccessoryFitting(input: {
  jobId: string;
  version: number;
  fitter: string;
  photoIds: string[];
}) {
  return call(
    'start_accessory_fitting',
    {
      target_job_id: input.jobId,
      expected_version: input.version,
      target_fitter_name: input.fitter,
      target_photo_ids: input.photoIds,
    },
    jobResult,
  );
}

export function markAccessoriesFitted(input: {
  jobId: string;
  version: number;
  itemIds: string[] | null;
}) {
  return call(
    'mark_accessories_fitted',
    { target_job_id: input.jobId, expected_version: input.version, target_item_ids: input.itemIds },
    jobResult.extend({ fitted: count, remaining: count }),
  );
}

export function recordAccessoryQc(input: {
  jobId: string;
  version: number;
  results: Record<string, boolean>;
  note: string | null;
  photoIds: string[];
}) {
  return call(
    'record_accessory_qc',
    {
      target_job_id: input.jobId,
      expected_version: input.version,
      target_results: input.results,
      target_note: input.note,
      target_photo_ids: input.photoIds,
    },
    jobResult.extend({ passed: z.boolean() }),
  );
}

export function cancelAccessoryJob(input: { jobId: string; version: number; reason: string }) {
  return call(
    'cancel_accessory_job',
    { target_job_id: input.jobId, expected_version: input.version, target_reason: input.reason },
    jobResult,
  );
}

export function requestAccessoryChange(input: { bookingId: string; note: string }) {
  return call(
    'request_accessory_change',
    { target_booking_id: input.bookingId, target_note: input.note },
    jobResult,
  );
}

export type OrderLineInput = { accessory_id: string; quantity: number; unit_cost: number };

export function saveAccessoryOrder(input: {
  orderId: string | null;
  version: number | null;
  branchId: string;
  supplierId: string;
  expectedOn: string | null;
  note: string | null;
  lines: OrderLineInput[];
  requestId: string;
}) {
  return call(
    'save_accessory_order',
    {
      target_order_id: input.orderId,
      expected_version: input.version,
      target_branch_id: input.branchId,
      target_supplier_id: input.supplierId,
      target_expected_on: input.expectedOn,
      target_note: input.note,
      target_lines: input.lines,
      target_request_id: input.requestId,
    },
    z.object({ id, version, po_number: z.string(), status: z.string(), replayed: z.boolean() }),
  );
}

export function updateAccessoryOrderStatus(input: {
  orderId: string;
  version: number;
  action: 'SUBMIT' | 'PLACE' | 'CANCEL';
  note: string | null;
}) {
  return call(
    'update_accessory_order_status',
    {
      target_order_id: input.orderId,
      expected_version: input.version,
      target_action: input.action,
      target_note: input.note,
    },
    recordResult,
  );
}

export function receiveAccessoryOrder(input: {
  orderId: string;
  version: number;
  lines: { line_id: string; quantity: number }[];
  note: string | null;
}) {
  return call(
    'receive_accessory_order',
    {
      target_order_id: input.orderId,
      expected_version: input.version,
      target_lines: input.lines,
      target_note: input.note,
    },
    recordResult.extend({ received_units: count, jobs_reserved: count }),
  );
}

export function saveAccessorySupplier(input: {
  supplierId: string | null;
  version: number | null;
  supplier: {
    name: string;
    gstin: string | null;
    contact_name: string | null;
    phone: string | null;
    email: string | null;
    lead_days: number;
    active: boolean;
  };
}) {
  return call(
    'save_accessory_supplier',
    {
      target_supplier_id: input.supplierId,
      expected_version: input.version,
      target_supplier: input.supplier,
    },
    z.object({ id, version }),
  );
}

export type SaleLineInput = { accessory_id: string; quantity: number; unit_price: number };

export function createCounterSale(input: {
  branchId: string;
  customerId: string | null;
  walkInName: string | null;
  walkInPhone: string | null;
  lines: SaleLineInput[];
  paymentMode: PaymentMode;
  paymentReference: string | null;
  dmsBillNumber: string | null;
  needsFitting: boolean;
  fittingOn: string | null;
  note: string | null;
  requestId: string;
}) {
  return call(
    'create_accessory_counter_sale',
    {
      target_sale: {
        branch_id: input.branchId,
        customer_id: input.customerId,
        walk_in_name: input.walkInName,
        walk_in_phone: input.walkInPhone,
        lines: input.lines,
        payment_mode: input.paymentMode,
        payment_reference: input.paymentReference,
        dms_bill_number: input.dmsBillNumber,
        needs_fitting: input.needsFitting,
        fitting_on: input.fittingOn,
        note: input.note,
      },
      target_request_id: input.requestId,
    },
    z.object({
      id,
      version,
      sale_number: z.string(),
      status: z.string(),
      replayed: z.boolean(),
    }),
  );
}

export function decideCounterSale(input: {
  saleId: string;
  version: number;
  approve: boolean;
  note: string | null;
}) {
  return call(
    'decide_accessory_counter_sale',
    {
      target_sale_id: input.saleId,
      expected_version: input.version,
      target_approve: input.approve,
      target_note: input.note,
    },
    recordResult,
  );
}

export function cancelCounterSale(input: { saleId: string; version: number; reason: string }) {
  return call(
    'cancel_accessory_counter_sale',
    { target_sale_id: input.saleId, expected_version: input.version, target_reason: input.reason },
    recordResult,
  );
}

export type CatalogueItemInput = {
  name: string;
  part_number: string;
  category: string;
  price: number;
  cost_price: number | null;
  hsn_code: string | null;
  description: string | null;
  oem: boolean;
  active: boolean;
  image_object_file_id: string | null;
  clear_image: boolean;
  fits: string[];
};

export function saveAccessoryItem(input: { accessoryId: string | null; item: CatalogueItemInput }) {
  return call(
    'save_accessory_item',
    { target_accessory_id: input.accessoryId, target_item: input.item },
    z.object({ id }),
  );
}

export function saveAccessoryPack(input: {
  packId: string | null;
  version: number | null;
  pack: {
    model_id: string;
    name: string;
    price: number;
    active: boolean;
    items: { accessory_id: string; quantity: number }[];
  } | null;
  remove?: boolean;
}) {
  return call(
    'save_accessory_pack',
    {
      target_pack_id: input.packId,
      expected_version: input.version,
      target_pack: input.pack ?? {},
      target_delete: input.remove ?? false,
    },
    z.object({ id, version: version.optional(), deleted: z.boolean().optional() }),
  );
}

export function saveAccessoriesSettings(input: {
  version: number;
  settings: {
    executive_discount_limit_pct: number;
    qc_items: string[];
    reorder_alerts: boolean;
    due_days_before_delivery: number;
  };
}) {
  return call(
    'save_accessories_settings',
    { expected_version: input.version, target_settings: input.settings },
    z.object({ version }),
  );
}

// ------------------------------------------------------------------ errors
const accessoryErrors: Record<string, string> = {
  ACCESSORIES_PERMISSION_REQUIRED: 'Your role cannot do this on the Accessories desk.',
  ACCESSORIES_LEAD_REQUIRED: 'Only the Accessories Manager can do this.',
  ACCESSORY_JOB_NOT_FOUND: 'This fitting job is gone or outside your branches.',
  ACCESSORY_JOB_VERSION_CONFLICT: 'Someone changed this job a moment ago. It has been refreshed.',
  ACCESSORY_JOB_NOT_YOURS: 'This job is someone else’s. Ask the Manager to give it to you.',
  ACCESSORY_JOB_ALREADY_TAKEN: 'Someone else took this job a moment ago.',
  ACCESSORY_JOB_CANCELLED: 'This job is cancelled.',
  ACCESSORY_JOB_DONE: 'This job is done.',
  ACCESSORY_ASSIGNEE_INVALID: 'Pick someone from the Accessories desk of this branch.',
  ACCESSORY_NOTE_REQUIRED: 'Write a note first.',
  ACCESSORY_STEP_NOT_ALLOWED: 'That step is not open for this job now.',
  INVALID_ACCESSORY_ACTION: 'That action is not allowed.',
  INVALID_ACCESSORY_ITEM: 'Check the item: quantity 1–20 and a price in rupees.',
  ACCESSORY_PRICE_ABOVE_MRP: 'The price cannot be above the MRP.',
  ACCESSORY_BOOKING_NOT_ACTIVE: 'The booking is cancelled or delivered.',
  ACCESSORY_NOT_FOUND: 'That item is not in the catalogue, or is switched off.',
  BOOKING_NOT_FOUND: 'This booking is gone or outside your access.',
  BOOKING_ACCESSORY_NOT_FOUND: 'That item is no longer on the booking.',
  BOOKING_ACCESSORY_VERSION_CONFLICT: 'That item changed a moment ago. It has been refreshed.',
  ACCESSORY_NOT_WAITING_APPROVAL: 'This item is not waiting for approval any more.',
  ACCESSORY_REASON_REQUIRED: 'Give a reason of at least a few words.',
  ACCESSORY_ALREADY_CANCELLED: 'That item is already removed.',
  ACCESSORY_RETURN_ALREADY_ASKED: 'A return is already asked for this item.',
  ACCESSORY_NO_RETURN_ASKED: 'No return is asked for this item.',
  ACCESSORY_FITTER_REQUIRED: 'Write the fitter’s name (and up to 12 photos).',
  ACCESSORY_WAITING_APPROVAL: 'An item is waiting for the Manager’s approval.',
  ACCESSORY_WAITING_CAR: 'The car is not allocated yet. Inventory allocates it.',
  ACCESSORY_WAITING_PARTS: 'Some parts are not reserved yet. Reserve them or order them first.',
  ACCESSORY_NOTHING_TO_FIT: 'Nothing reserved to fit yet.',
  ACCESSORY_FILE_INVALID: 'Upload the photo to this job first.',
  INVALID_ACCESSORY_QC: 'Check the quality check form.',
  ACCESSORY_QC_INCOMPLETE: 'Answer every check.',
  ACCESSORY_QC_NOTE_REQUIRED: 'A failed check needs a note for the fitter.',
  ACCESSORY_NOT_ENOUGH_STOCK: 'Not enough free stock in this branch.',
  INVALID_ACCESSORY_ORDER: 'Check the order: up to 60 items, quantities and costs in rupees.',
  ACCESSORY_ORDER_DUPLICATE_ITEM: 'An item appears twice on the order.',
  ACCESSORY_SUPPLIER_NOT_FOUND: 'Pick an active supplier.',
  ACCESSORY_ORDER_NOT_FOUND: 'This order is gone or outside your branches.',
  ACCESSORY_ORDER_VERSION_CONFLICT:
    'Someone changed this order a moment ago. It has been refreshed.',
  ACCESSORY_ORDER_NOT_EDITABLE: 'This order can no longer be changed.',
  ACCESSORY_ORDER_NOT_YOURS: 'This order was raised by someone else.',
  ACCESSORY_ORDER_STEP_NOT_ALLOWED: 'That step is not open for this order now.',
  ACCESSORY_ORDER_NOT_PLACED: 'Goods come in only on a placed order.',
  INVALID_ACCESSORY_RECEIPT: 'Enter how many came in for at least one item.',
  ACCESSORY_RECEIPT_TOO_MANY: 'More than was ordered cannot be received.',
  INVALID_ACCESSORY_SUPPLIER: 'Check the supplier: name, GSTIN, email and lead days (up to 120).',
  ACCESSORY_SUPPLIER_EXISTS: 'A supplier with this name already exists.',
  ACCESSORY_SUPPLIER_VERSION_CONFLICT: 'The supplier changed a moment ago. It has been refreshed.',
  INVALID_ACCESSORY_SALE: 'Check the sale: items, quantities, prices and the payment.',
  ACCESSORY_SALE_CUSTOMER_REQUIRED:
    'Pick the customer, or give a walk-in’s name and 10-digit mobile number.',
  ACCESSORY_SALE_DUPLICATE_ITEM: 'An item appears twice on the sale.',
  CUSTOMER_NOT_FOUND: 'That customer is not found.',
  ACCESSORY_SALE_NOT_FOUND: 'This sale is gone or outside your branches.',
  ACCESSORY_SALE_VERSION_CONFLICT: 'This sale changed a moment ago. It has been refreshed.',
  ACCESSORY_SALE_NOT_WAITING: 'This sale is not waiting for approval any more.',
  ACCESSORY_SALE_ALREADY_CANCELLED: 'This sale is already cancelled.',
  ACCESSORY_COST_ABOVE_MRP: 'Our cost cannot be above the MRP.',
  ACCESSORY_CATEGORY_UNKNOWN: 'Pick a category from the list.',
  INVALID_ACCESSORY_DATA: 'Check the name, part number and price.',
  INVALID_ACCESSORY_PACK: 'Give the pack a name, a price, the model and 1–30 items.',
  ACCESSORY_PACK_EXISTS: 'This model already has a pack with that name.',
  ACCESSORY_PACK_NOT_FOUND: 'This pack is gone.',
  ACCESSORY_PACK_VERSION_CONFLICT: 'The pack changed a moment ago. It has been refreshed.',
  INVALID_ACCESSORIES_SETTINGS:
    'Limit 0–100%, 0–30 days before delivery and 1–15 checks, each different.',
  ACCESSORIES_SETTINGS_VERSION_CONFLICT:
    'The settings were changed a moment ago. They have been refreshed.',
  INVALID_ACCESSORY_QUERY: 'That filter is not valid.',
  INVALID_ACCESSORIES_PERIOD: 'Pick a period of up to 400 days.',
  BRANCH_ACCESS_REQUIRED: 'That branch is outside your access.',
  BRANCH_SCOPE_DENIED: 'One of those showrooms is outside your access.',
  INVALID_ACCESSORY_FREE:
    'Choose the showrooms, and a free-until date only for a free item, from today up to two years ahead.',
  DOCUMENT_UPLOAD_PRESIGN_FAILED: 'The photo could not be uploaded. Check its type and size.',
  DOCUMENT_UPLOAD_TRANSFER_FAILED: 'The upload was interrupted. Try again.',
  DOCUMENT_UPLOAD_FINALIZE_FAILED: 'The upload could not be confirmed. Try again.',
  REPORT_EXPORT_PERMISSION_REQUIRED: 'Your role cannot export this report.',
};

export function accessoriesErrorText(error: unknown) {
  const message = (error as { message?: string } | null)?.message ?? '';
  return accessoryErrors[message] ?? 'That did not work. Refresh and try again.';
}

export function isAccessoriesConflict(error: unknown) {
  const message = (error as { message?: string } | null)?.message ?? '';
  return message.endsWith('VERSION_CONFLICT') || message === 'ACCESSORY_JOB_ALREADY_TAKEN';
}

export const accessoriesKeys = {
  all: ['accessories'] as const,
  jobs: () => [...accessoriesKeys.all, 'jobs'] as const,
  job: (jobId: string) => [...accessoriesKeys.all, 'job', jobId] as const,
  sales: () => [...accessoriesKeys.all, 'sales'] as const,
  sale: (saleId: string) => [...accessoriesKeys.all, 'sale', saleId] as const,
  orders: () => [...accessoriesKeys.all, 'orders'] as const,
  order: (orderId: string) => [...accessoriesKeys.all, 'order', orderId] as const,
  suppliers: () => [...accessoriesKeys.all, 'suppliers'] as const,
  catalogue: () => [...accessoriesKeys.all, 'catalogue'] as const,
  packs: () => [...accessoriesKeys.all, 'packs'] as const,
  settings: () => [...accessoriesKeys.all, 'settings'] as const,
  dashboard: () => [...accessoriesKeys.all, 'dashboard'] as const,
  performance: () => [...accessoriesKeys.all, 'performance'] as const,
  bookingCard: (bookingId: string) => [...accessoriesKeys.all, 'booking-card', bookingId] as const,
};

export { rupees } from '@/features/insurance/insurance-api';
