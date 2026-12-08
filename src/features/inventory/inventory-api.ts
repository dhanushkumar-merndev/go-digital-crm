import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { readRpc } from '@/lib/supabase/read-rpc';
import { fetchCachedDashboard } from '@/lib/query/cached-dashboard-api';
import {
  InventoryVersionConflictError,
  inventoryAgeValue,
  inventoryFilterValue,
  isInventoryVersionConflict,
  type InventoryQuery,
} from './inventory-query';

const nullableString = z.string().nullable();
const nullableUuid = z.uuid().nullable();

export type InventoryPermissions = {
  organizationId: string;
  scopeKey: string;
  canStockCheck: boolean;
  canView: boolean;
  canCreate: boolean;
  canUpdate: boolean;
  canMove: boolean;
  canAllocate: boolean;
};

export async function fetchInventoryPermissions(): Promise<InventoryPermissions> {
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

  const permissionKeys = [
    'inventory.stock_check',
    'inventory.view',
    'inventory.create',
    'inventory.update',
    'inventory.move',
    'inventory.allocate',
  ];
  const responses = await Promise.all(
    permissionKeys.map((target_permission) =>
      supabase.rpc('authorize_action', {
        target_organization_id: context.organization_id,
        target_permission,
        target_branch_id: null,
      }),
    ),
  );
  const failed = responses.find((response) => response.error);
  if (failed?.error) throw failed.error;
  if (!responses[0]?.data && !responses[1]?.data)
    throw new Error('INVENTORY_READ_PERMISSION_REQUIRED');
  return {
    organizationId: context.organization_id,
    scopeKey: `${context.role_key ?? 'unknown'}:${context.data_scope ?? 'unknown'}`,
    canStockCheck: Boolean(responses[0]?.data),
    canView: Boolean(responses[1]?.data),
    canCreate: Boolean(responses[2]?.data),
    canUpdate: Boolean(responses[3]?.data),
    canMove: Boolean(responses[4]?.data),
    canAllocate: Boolean(responses[5]?.data),
  };
}

export type InventoryBranch = { id: string; name: string };

export async function fetchInventoryBranches(signal?: AbortSignal): Promise<InventoryBranch[]> {
  const request = createClient()
    .from('branches')
    .select('id,name')
    .eq('active', true)
    .is('deleted_at', null)
    .order('name');
  const data = await readRpc(request, signal);
  return z.array(z.object({ id: z.uuid(), name: z.string() })).parse(data);
}

const chartDatumSchema = z.object({
  name: z.string(),
  value: z.coerce.number().int().nonnegative(),
  secondary: z.coerce.number().int().nonnegative().optional(),
});

const modelShowcaseSchema = z.object({
  name: z.string(),
  brand_name: z.string().nullable().optional(),
  total: z.coerce.number().int().nonnegative(),
  available: z.coerce.number().int().nonnegative(),
  allocated: z.coerce.number().int().nonnegative(),
  pipeline: z.coerce.number().int().nonnegative(),
  cover_image_id: nullableUuid.optional(),
});
export type InventoryModelShowcase = z.infer<typeof modelShowcaseSchema>;

const inventoryDashboardSchema = z.object({
  kpis: z.object({
    stock_value: z.coerce.number().nonnegative().optional(),
    stock_value_has_costs: z.boolean().optional(),
    total_stock: z.coerce.number().int().nonnegative(),
    available: z.coerce.number().int().nonnegative(),
    reserved: z.coerce.number().int().nonnegative(),
    allocated: z.coerce.number().int().nonnegative(),
    in_transit: z.coerce.number().int().nonnegative(),
    ageing_stock: z.coerce.number().int().nonnegative(),
    ready_for_delivery: z.coerce.number().int().nonnegative(),
    low_stock_models: z.coerce.number().int().nonnegative(),
  }),
  model_distribution: z.array(chartDatumSchema),
  branch_distribution: z.array(chartDatumSchema),
  model_showcase: z.array(modelShowcaseSchema).optional().default([]),
  pipeline_breakdown: z.array(chartDatumSchema).optional().default([]),
  attention: z.object({
    ageing_90_plus: z.coerce.number().int().nonnegative(),
    on_hold: z.coerce.number().int().nonnegative(),
    incoming: z.coerce.number().int().nonnegative(),
    allocation_pending: z.coerce.number().int().nonnegative(),
  }),
});

export type InventoryDashboard = z.infer<typeof inventoryDashboardSchema>;

export async function fetchInventoryDashboardSnapshot(input?: {
  manualRefresh?: boolean;
  signal?: AbortSignal;
}) {
  return fetchCachedDashboard({
    resource: 'inventory-dashboard',
    schema: inventoryDashboardSchema,
    manualRefresh: input?.manualRefresh,
    signal: input?.signal,
  });
}

export type InventoryDashboardSnapshot = Awaited<
  ReturnType<typeof fetchInventoryDashboardSnapshot>
>;

export async function fetchInventoryDashboard(): Promise<InventoryDashboard> {
  const cached = await fetchInventoryDashboardSnapshot();
  return cached.result;
}

export const stockUnitSchema = z.object({
  id: z.uuid(),
  organization_id: z.uuid(),
  branch_id: z.uuid(),
  variant_id: z.uuid(),
  vin: z.string(),
  chassis_number: z.string(),
  engine_number: nullableString,
  color: nullableString,
  status: z.string(),
  received_at: nullableString,
  created_at: z.string(),
  updated_at: z.string(),
  version: z.coerce.number().int().positive(),
  days_in_stock: z.coerce.number().int().nonnegative(),
  branch_name: z.string(),
  brand_name: z.string(),
  model_name: z.string(),
  variant_name: z.string(),
  allocation_id: nullableUuid,
  allocation_status: nullableString,
  booking_id: nullableUuid,
  booking_number: nullableString,
  cover_image_id: nullableUuid.optional(),
  photo_object_file_id: nullableUuid.optional(),
  hold_reason: nullableString.optional(),
  stock_order_id: nullableUuid.optional(),
  purchase_cost: z.coerce.number().nullable().optional(),
  yard_location: nullableString.optional(),
  key_location: nullableString.optional(),
});

export type StockUnit = z.infer<typeof stockUnitSchema>;

const stockUnitPageSchema = z.object({
  records: z.array(stockUnitSchema),
  total: z.coerce.number().int().nonnegative(),
  kpis: z.object({
    total_stock: z.coerce.number().int().nonnegative(),
    available: z.coerce.number().int().nonnegative(),
    reserved: z.coerce.number().int().nonnegative(),
    allocated: z.coerce.number().int().nonnegative(),
    ageing_60_plus: z.coerce.number().int().nonnegative(),
    on_hold: z.coerce.number().int().nonnegative(),
  }),
});

export type StockUnitPage = z.infer<typeof stockUnitPageSchema>;

export async function fetchStockUnitPage(query: InventoryQuery, signal?: AbortSignal) {
  const request = createClient().rpc('get_stock_unit_page', {
    target_search: query.search,
    target_page: query.page,
    target_page_size: query.pageSize,
    target_status: inventoryFilterValue(query.filter),
    target_branch_id: query.branchId || null,
    target_age: inventoryAgeValue(query.age),
    target_sort: query.sort,
    target_received_from: query.receivedFrom || null,
    target_received_to: query.receivedTo || null,
  });
  const data = await readRpc(request, signal);
  return stockUnitPageSchema.parse(data);
}

const stockCheckRowSchema = z.object({
  key: z.string(),
  branch_id: z.uuid(),
  variant_id: z.uuid(),
  branch_name: z.string(),
  brand_name: z.string(),
  model_name: z.string(),
  variant_name: z.string(),
  cover_image_id: nullableUuid.optional(),
  color: nullableString,
  fuel: nullableString,
  transmission: nullableString,
  available: z.coerce.number().int().nonnegative(),
  reserved: z.coerce.number().int().nonnegative(),
  allocated: z.coerce.number().int().nonnegative(),
  incoming: z.coerce.number().int().nonnegative(),
  availability: z.string(),
});

const stockCheckPageSchema = z.object({
  records: z.array(stockCheckRowSchema),
  total: z.coerce.number().int().nonnegative(),
  kpis: z.object({
    available_units: z.coerce.number().int().nonnegative(),
    limited_groups: z.coerce.number().int().nonnegative(),
    incoming_units: z.coerce.number().int().nonnegative(),
    unavailable_groups: z.coerce.number().int().nonnegative(),
  }),
});

export type StockCheckPage = z.infer<typeof stockCheckPageSchema>;

const stockCheckFilterOptionsSchema = z.object({
  brands: z.array(z.string()),
  models: z.array(z.string()),
  variants: z.array(z.string()),
  fuels: z.array(z.string()),
  transmissions: z.array(z.string()),
  colors: z.array(z.string()),
});

export type StockCheckFilterOptions = z.infer<typeof stockCheckFilterOptionsSchema>;

export async function fetchStockCheckFilterOptions(
  branchId: string,
  signal?: AbortSignal,
): Promise<StockCheckFilterOptions> {
  const request = createClient().rpc('get_stock_check_filter_options', {
    target_branch_id: branchId || null,
  });
  const data = await readRpc(request, signal);
  return stockCheckFilterOptionsSchema.parse(data);
}

export async function fetchStockCheckPage(query: InventoryQuery, signal?: AbortSignal) {
  const request = createClient().rpc('get_stock_check_page_v2', {
    target_search: query.search,
    target_page: query.page,
    target_page_size: query.pageSize,
    target_availability: inventoryFilterValue(query.filter),
    target_branch_id: query.branchId || null,
    target_sort: query.sort,
    target_brand: query.brand || null,
    target_model: query.model || null,
    target_variant: query.variant || null,
    target_fuel: query.fuel || null,
    target_transmission: query.transmission || null,
    target_color: query.color || null,
  });
  const data = await readRpc(request, signal);
  return stockCheckPageSchema.parse(data);
}

export const allocationRowSchema = z.object({
  id: z.uuid(),
  branch_id: z.uuid(),
  stock_unit_id: z.uuid(),
  booking_id: nullableUuid,
  allocation_method: z.string(),
  status: z.string(),
  allocated_at: z.string(),
  released_at: nullableString,
  release_reason: nullableString,
  updated_at: z.string(),
  version: z.coerce.number().int().positive(),
  stock_version: z.coerce.number().int().positive(),
  vin: z.string(),
  stock_status: z.string(),
  stage: z.string(),
  color: nullableString,
  branch_name: z.string(),
  brand_name: z.string(),
  model_name: z.string(),
  variant_name: z.string(),
  booking_number: nullableString,
  allocated_by_name: nullableString,
  cover_image_id: nullableUuid.optional(),
  photo_object_file_id: nullableUuid.optional(),
});

export type AllocationRow = z.infer<typeof allocationRowSchema>;

const allocationPageSchema = z.object({
  records: z.array(allocationRowSchema),
  total: z.coerce.number().int().nonnegative(),
  kpis: z.object({
    active: z.coerce.number().int().nonnegative(),
    reserved: z.coerce.number().int().nonnegative(),
    allocated: z.coerce.number().int().nonnegative(),
    released: z.coerce.number().int().nonnegative(),
    held: z.coerce.number().int().nonnegative(),
    ready: z.coerce.number().int().nonnegative(),
    delivered: z.coerce.number().int().nonnegative(),
    undone: z.coerce.number().int().nonnegative(),
  }),
});

export type AllocationPage = z.infer<typeof allocationPageSchema>;

export async function fetchAllocationPage(query: InventoryQuery, signal?: AbortSignal) {
  const request = createClient().rpc('get_stock_allocation_page', {
    target_search: query.search,
    target_page: query.page,
    target_page_size: query.pageSize,
    target_status: inventoryFilterValue(query.filter),
    target_branch_id: query.branchId || null,
    target_sort: query.sort,
    target_from: query.receivedFrom || null,
    target_to: query.receivedTo || null,
  });
  const data = await readRpc(request, signal);
  return allocationPageSchema.parse(data);
}

export const movementRowSchema = z.object({
  id: z.uuid(),
  stock_unit_id: z.uuid(),
  from_branch_id: nullableUuid,
  to_branch_id: nullableUuid,
  movement_type: z.string(),
  reason: nullableString,
  moved_at: z.string(),
  vin: z.string(),
  stock_status: z.string(),
  brand_name: z.string(),
  model_name: z.string(),
  variant_name: z.string(),
  from_branch_name: nullableString,
  to_branch_name: nullableString,
  moved_by_name: nullableString,
  cover_image_id: nullableUuid.optional(),
  photo_object_file_id: nullableUuid.optional(),
});

export type MovementRow = z.infer<typeof movementRowSchema>;

const movementPageSchema = z.object({
  records: z.array(movementRowSchema),
  total: z.coerce.number().int().nonnegative(),
  kpis: z.object({
    movements_today: z.coerce.number().int().nonnegative(),
    transfers: z.coerce.number().int().nonnegative(),
    intakes: z.coerce.number().int().nonnegative(),
    status_changes: z.coerce.number().int().nonnegative(),
  }),
});

export type MovementPage = z.infer<typeof movementPageSchema>;

export async function fetchMovementPage(query: InventoryQuery, signal?: AbortSignal) {
  const request = createClient().rpc('get_stock_movement_page', {
    target_search: query.search,
    target_page: query.page,
    target_page_size: query.pageSize,
    target_movement_type: inventoryFilterValue(query.filter),
    target_branch_id: query.branchId || null,
    target_sort: query.sort,
    target_from: query.receivedFrom || null,
    target_to: query.receivedTo || null,
  });
  const data = await readRpc(request, signal);
  return movementPageSchema.parse(data);
}

const optionSchema = z.object({
  id: z.uuid(),
  label: z.string(),
  ex_showroom_price: z.coerce.number().nullable().optional(),
});
export type InventoryVariantOption = z.infer<typeof optionSchema>;

export async function fetchVariantOptions(search: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_inventory_variant_options', {
    target_search: search.trim().slice(0, 100),
    target_limit: 25,
  });
  const data = await readRpc(request, signal);
  return z.array(optionSchema).parse(data);
}

const bookingOptionSchema = z.object({
  id: z.uuid(),
  booking_number: z.string(),
  customer_name: nullableString,
});
export type InventoryBookingOption = z.infer<typeof bookingOptionSchema>;

export async function fetchBookingOptions(branchId: string, search: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_inventory_booking_options', {
    target_branch_id: branchId,
    target_search: search.trim().slice(0, 100),
    target_limit: 25,
  });
  const data = await readRpc(request, signal);
  return z.array(bookingOptionSchema).parse(data);
}

const stockDetailSchema = stockUnitSchema
  .omit({
    days_in_stock: true,
    allocation_id: true,
    allocation_status: true,
    booking_id: true,
    booking_number: true,
  })
  .extend({
    movements: z.array(
      z.object({
        id: z.uuid(),
        movement_type: z.string(),
        from_branch_name: nullableString,
        to_branch_name: nullableString,
        reason: nullableString,
        moved_by_name: nullableString,
        moved_at: z.string(),
      }),
    ),
    allocations: z.array(
      z.object({
        id: z.uuid(),
        booking_id: nullableUuid,
        booking_number: nullableString,
        allocation_method: z.string(),
        status: z.string(),
        allocated_at: z.string(),
        released_at: nullableString,
        release_reason: nullableString,
        version: z.coerce.number().int().positive(),
      }),
    ),
    can_see_cost: z.boolean().optional(),
    can_see_margin: z.boolean().optional(),
    selling_price: z.coerce.number().nullable().optional(),
    booking_price: z.coerce.number().nullable().optional(),
  });

export type StockUnitDetail = z.infer<typeof stockDetailSchema>;

export async function fetchStockUnitDetail(stockUnitId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_stock_unit_detail', {
    target_stock_unit_id: stockUnitId,
  });
  const data = await readRpc(request, signal);
  return stockDetailSchema.parse(data);
}

const stockMutationSchema = z.object({
  stock_unit_id: z.uuid(),
  version: z.coerce.number().int().positive(),
  status: z.string(),
  branch_id: z.uuid().optional(),
  replayed: z.boolean(),
});

export type CreateStockInput = {
  organizationId: string;
  branchId: string;
  variantId: string;
  vin: string;
  chassisNumber: string;
  engineNumber: string | null;
  color: string | null;
  status: 'INCOMING' | 'AVAILABLE';
  receivedAt: string | null;
  requestId: string;
};

export async function createStockUnit(input: CreateStockInput) {
  const { data, error } = await createClient().rpc('create_stock_unit', {
    target_organization_id: input.organizationId,
    target_branch_id: input.branchId,
    target_variant_id: input.variantId,
    target_vin: input.vin,
    target_chassis_number: input.chassisNumber,
    target_engine_number: input.engineNumber,
    target_color: input.color,
    target_status: input.status,
    target_received_at: input.receivedAt,
    target_request_id: input.requestId,
  });
  if (error) throw error;
  return stockMutationSchema.parse(data);
}

export async function setStockUnitPhoto(input: {
  stockUnitId: string;
  expectedVersion: number;
  photoObjectFileId: string | null;
}) {
  const { data, error } = await createClient().rpc('set_stock_unit_photo', {
    target_stock_unit_id: input.stockUnitId,
    expected_version: input.expectedVersion,
    target_photo_object_file_id: input.photoObjectFileId,
  });
  if (isInventoryVersionConflict(error)) throw new InventoryVersionConflictError();
  if (error) throw error;
  return z
    .object({
      id: z.uuid(),
      version: z.coerce.number().int().positive(),
      photo_object_file_id: nullableUuid,
    })
    .parse(data);
}

/** Purchase cost, yard and key for one car. */
export async function setStockUnitDetails(input: {
  stockUnitId: string;
  expectedVersion: number;
  purchaseCost: number | null;
  yardLocation: string;
  keyLocation: string;
}) {
  const { data, error } = await createClient().rpc('set_stock_unit_details', {
    target_stock_unit_id: input.stockUnitId,
    expected_version: input.expectedVersion,
    target_purchase_cost: input.purchaseCost,
    target_yard_location: input.yardLocation,
    target_key_location: input.keyLocation,
  });
  if (isInventoryVersionConflict(error)) throw new InventoryVersionConflictError();
  if (error) throw error;
  return z.object({ id: z.uuid(), version: z.coerce.number().int().positive() }).parse(data);
}

/** Fills a variant's missing selling (ex-showroom) price; quotations auto-fill from it. */
export async function setVariantSellingPrice(variantId: string, price: number) {
  const { error } = await createClient().rpc('set_variant_selling_price', {
    target_variant_id: variantId,
    target_price: price,
  });
  if (error) throw error;
}

export type UpdateStockInput = {
  stockUnitId: string;
  expectedVersion: number;
  engineNumber: string | null;
  color: string | null;
  receivedAt: string | null;
  reason: string;
  requestId: string;
};

export async function updateStockUnit(input: UpdateStockInput) {
  const { data, error } = await createClient().rpc('update_stock_unit', {
    target_stock_unit_id: input.stockUnitId,
    expected_version: input.expectedVersion,
    target_engine_number: input.engineNumber,
    target_color: input.color,
    target_received_at: input.receivedAt,
    target_reason: input.reason,
    target_request_id: input.requestId,
  });
  if (isInventoryVersionConflict(error)) throw new InventoryVersionConflictError();
  if (error) throw error;
  return stockMutationSchema.parse(data);
}

export type ChangeStockStatusInput = {
  stockUnitId: string;
  expectedVersion: number;
  status: string;
  reason: string;
  requestId: string;
};

export async function changeStockStatus(input: ChangeStockStatusInput) {
  const { data, error } = await createClient().rpc('set_stock_unit_status', {
    target_stock_unit_id: input.stockUnitId,
    expected_version: input.expectedVersion,
    target_status: input.status,
    target_reason: input.reason,
    target_request_id: input.requestId,
  });
  if (isInventoryVersionConflict(error)) throw new InventoryVersionConflictError();
  if (error) throw error;
  return stockMutationSchema.parse(data);
}

export type MoveStockInput = {
  stockUnitId: string;
  expectedVersion: number;
  toBranchId: string;
  reason: string;
  requestId: string;
};

export async function moveStockUnit(input: MoveStockInput) {
  const { data, error } = await createClient().rpc('move_stock_unit', {
    target_stock_unit_id: input.stockUnitId,
    expected_version: input.expectedVersion,
    target_to_branch_id: input.toBranchId,
    target_reason: input.reason,
    target_request_id: input.requestId,
  });
  if (isInventoryVersionConflict(error)) throw new InventoryVersionConflictError();
  if (error) throw error;
  return stockMutationSchema.parse(data);
}

const allocationMutationSchema = z.object({
  stock_unit_id: z.uuid(),
  stock_version: z.coerce.number().int().positive(),
  stock_status: z.string(),
  allocation_id: z.uuid(),
  allocation_version: z.coerce.number().int().positive(),
  allocation_status: z.string(),
  booking_id: z.uuid().optional(),
  replayed: z.boolean(),
});

export type AllocateStockInput = {
  stockUnitId: string;
  expectedStockVersion: number;
  bookingId: string;
  allocationStatus: 'RESERVED' | 'ALLOCATED';
  existingAllocationId: string | null;
  expectedAllocationVersion: number | null;
  requestId: string;
};

export async function allocateStockUnit(input: AllocateStockInput) {
  const { data, error } = await createClient().rpc('allocate_stock_unit', {
    target_stock_unit_id: input.stockUnitId,
    expected_stock_version: input.expectedStockVersion,
    target_booking_id: input.bookingId,
    target_allocation_status: input.allocationStatus,
    target_existing_allocation_id: input.existingAllocationId,
    expected_allocation_version: input.expectedAllocationVersion,
    target_request_id: input.requestId,
  });
  if (isInventoryVersionConflict(error)) throw new InventoryVersionConflictError();
  if (error) throw error;
  return allocationMutationSchema.parse(data);
}

export type ReleaseAllocationInput = {
  allocationId: string;
  expectedAllocationVersion: number;
  expectedStockVersion: number;
  reason: string;
  requestId: string;
};

export async function releaseStockAllocation(input: ReleaseAllocationInput) {
  const { data, error } = await createClient().rpc('release_stock_allocation', {
    target_allocation_id: input.allocationId,
    expected_allocation_version: input.expectedAllocationVersion,
    expected_stock_version: input.expectedStockVersion,
    target_reason: input.reason,
    target_request_id: input.requestId,
  });
  if (isInventoryVersionConflict(error)) throw new InventoryVersionConflictError();
  if (error) throw error;
  return allocationMutationSchema.omit({ booking_id: true }).parse(data);
}

const performanceCount = z.coerce.number().int().nonnegative();
const inventoryPerformanceSchema = z.object({
  from: z.string(),
  to: z.string(),
  kpis: z.object({
    allocations: performanceCount,
    active_allocations: performanceCount,
    movements: performanceCount,
    transfers: performanceCount,
    intakes: performanceCount,
  }),
  daily: z.array(
    z.object({ day: z.string(), allocations: performanceCount, movements: performanceCount }),
  ),
});
export type InventoryPerformance = z.infer<typeof inventoryPerformanceSchema>;

/** The caller's own allocations and stock movements, for My Performance. */
export async function fetchInventoryPerformance(
  range: { from: string; to: string },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_inventory_performance', {
    target_from_date: range.from,
    target_to_date: range.to,
    target_timezone: 'Asia/Kolkata',
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return inventoryPerformanceSchema.parse(data);
}

// ---------------------------------------------------------------------------------------
// Dashboard insights (§54.7 §9): get_inventory_dashboard_insights(target_branch_id)
// ---------------------------------------------------------------------------------------
const count = z.coerce.number().int().nonnegative();
const amount = z.coerce.number();

const waitingBookingSchema = z.object({
  id: z.uuid(),
  booking_number: z.string(),
  customer_name: nullableString,
  consultant_name: nullableString,
  branch_name: z.string(),
  vehicle: nullableString,
  color: nullableString,
  created_at: z.string(),
  expected_delivery_date: nullableString,
  days_waiting: count,
  days_to_delivery: z.coerce.number().int().nullable(),
  free_here: count,
  free_elsewhere: count,
  on_the_way: count,
  cover_image_id: nullableUuid.optional(),
});
export type WaitingBooking = z.infer<typeof waitingBookingSchema>;

const pipelineUnitSchema = z.object({
  id: z.uuid(),
  vin: z.string(),
  vehicle: z.string(),
  color: nullableString,
  since: z.string(),
  cover_image_id: nullableUuid.optional(),
  photo_object_file_id: nullableUuid.optional(),
  branch: nullableString.optional(),
  from_branch: nullableString.optional(),
  to_branch: nullableString.optional(),
});

const inventoryInsightsSchema = z.object({
  waiting_summary: z.object({
    total: count,
    can_allocate_now: count,
    free_elsewhere: count,
    on_the_way_only: count,
    no_stock: count,
    no_variant: count,
    due_7_days: count,
    overdue: count,
  }),
  waiting: z.array(waitingBookingSchema),
  shortages: z.array(
    z.object({
      variant_id: z.uuid(),
      vehicle: z.string(),
      waiting: count,
      free: count,
      incoming: count,
      short_by: z.coerce.number().int(),
    }),
  ),
  surplus: z.array(
    z.object({ variant_id: z.uuid(), vehicle: z.string(), free: count, waiting: count }),
  ),
  ageing: z.object({
    bands: z.array(z.object({ band: z.string(), units: count, value: amount })),
    unsold_units: count,
    unsold_value: amount,
    oldest: z.array(
      z.object({
        id: z.uuid(),
        vin: z.string(),
        vehicle: z.string(),
        color: nullableString,
        status: z.string(),
        days: count,
        price: amount,
        cover_image_id: nullableUuid.optional(),
        photo_object_file_id: nullableUuid.optional(),
        branch: nullableString,
      }),
    ),
  }),
  pipeline: z.object({
    incoming: z.array(pipelineUnitSchema),
    incoming_total: count,
    in_transit: z.array(pipelineUnitSchema),
    in_transit_total: count,
    on_hold: z.array(pipelineUnitSchema),
    on_hold_total: count,
  }),
  today: z.object({
    received: count,
    allocated: count,
    released: count,
    transferred: count,
    delivered: count,
  }),
  duplicate_variants: z
    .array(z.object({ vehicle: z.string(), copies: count, free: count, waiting: count }))
    .default([]),
  branches: z.array(z.object({ id: z.uuid(), name: z.string() })),
});
export type InventoryInsights = z.infer<typeof inventoryInsightsSchema>;

export async function fetchInventoryInsights(branchId: string | null, signal?: AbortSignal) {
  const request = createClient().rpc('get_inventory_dashboard_insights', {
    target_branch_id: branchId,
  });
  return inventoryInsightsSchema.parse(await readRpc(request, signal));
}

// "Pick a car for this booking": get_booking_allocation_candidates
const allocationCandidatesSchema = z.object({
  booking: z.object({
    id: z.uuid(),
    booking_number: z.string(),
    status: z.string(),
    branch_id: z.uuid(),
    branch_name: nullableString,
    customer_name: nullableString,
    variant_id: nullableUuid,
    vehicle: nullableString,
    cover_image_id: nullableUuid.optional(),
    color: nullableString,
    expected_delivery_date: nullableString,
    has_car: z.boolean(),
  }),
  candidates: z.array(
    z.object({
      id: z.uuid(),
      vin: z.string(),
      color: nullableString,
      version: z.coerce.number().int().positive(),
      branch_id: z.uuid(),
      branch_name: z.string(),
      days_in_stock: count,
      same_branch: z.boolean(),
      colour_match: z.boolean(),
      rank: z.coerce.number().int(),
      cover_image_id: nullableUuid.optional(),
      photo_object_file_id: nullableUuid.optional(),
    }),
  ),
});
export type AllocationCandidates = z.infer<typeof allocationCandidatesSchema>;

export async function fetchAllocationCandidates(bookingId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_booking_allocation_candidates', {
    target_booking_id: bookingId,
  });
  return allocationCandidatesSchema.parse(await readRpc(request, signal));
}
