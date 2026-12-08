import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { readRpc } from '@/lib/supabase/read-rpc';

// Test-drive fleet (AGENTS.md §54.2 §18-27): demo cars, their papers and condition, and the
// "Assign fleet car" step for test drives Sales booked without a car.

export const fleetViews = ['ACTIVE', 'READY', 'ATTENTION', 'ON_DRIVE', 'RETIRED'] as const;
export type FleetView = (typeof fleetViews)[number];
export const fleetConditions = ['READY', 'NEEDS_CLEANING', 'DAMAGED', 'IN_SERVICE'] as const;
export const fleetFuelLevels = ['FULL', 'THREE_QUARTER', 'HALF', 'QUARTER', 'RESERVE'] as const;

const count = z.coerce.number().int().nonnegative();
const text = z.string().nullable();

const fleetRowSchema = z.object({
  stock_unit_id: z.uuid(),
  version: z.coerce.number().int().positive(),
  vin: z.string(),
  vehicle: z.string(),
  color: text,
  branch_id: z.uuid(),
  branch_name: text,
  registration_number: text,
  registration_date: text,
  insurance_policy_number: text,
  insurance_expiry: text,
  puc_expiry: text,
  odometer_km: z.coerce.number().int().nullable(),
  fuel_level: text,
  condition: z.enum(fleetConditions),
  last_service_at: text,
  next_service_date: text,
  next_service_km: z.coerce.number().int().nullable(),
  key_location: text,
  notes: text,
  retired_at: text,
  retire_reason: text,
  insurance_due: z.boolean(),
  puc_due: z.boolean(),
  service_due: z.boolean(),
  papers_missing: z.boolean(),
  on_drive: z.boolean(),
  drives_30d: count,
  next_drive_at: text,
  photo_object_file_id: z.string().nullable().optional(),
  cover_image_id: z.string().nullable().optional(),
});
export type FleetRow = z.infer<typeof fleetRowSchema>;

const fleetPageSchema = z.object({
  total: count,
  can_edit: z.boolean(),
  is_lead: z.boolean(),
  kpis: z.object({
    total: count,
    ready: count,
    attention: count,
    on_drive: count,
    papers_due: count,
    service_due: count,
    drives_today: count,
    retired: count,
  }),
  rows: z.array(fleetRowSchema),
});
export type FleetPage = z.infer<typeof fleetPageSchema>;

export type FleetQuery = {
  view: FleetView;
  branchId: string;
  search: string;
  page: number;
  pageSize: 25 | 50 | 100;
};

export async function fetchFleetPage(query: FleetQuery, signal?: AbortSignal) {
  const request = createClient().rpc('get_test_drive_fleet_page', {
    target_view: query.view,
    target_branch_id: query.branchId || null,
    target_search: query.search.trim() || null,
    page_number: query.page,
    page_size: query.pageSize,
  });
  return fleetPageSchema.parse(await readRpc(request, signal));
}

export type FleetFields = Partial<{
  registration_number: string;
  registration_date: string;
  insurance_policy_number: string;
  insurance_expiry: string;
  puc_expiry: string;
  odometer_km: number;
  fuel_level: string;
  condition: string;
  last_service_at: string;
  next_service_date: string;
  next_service_km: number | null;
  key_location: string;
  notes: string;
}>;

export async function updateFleetVehicle(
  stockUnitId: string,
  version: number,
  fields: FleetFields,
) {
  const { data, error } = await createClient().rpc('update_test_drive_fleet_vehicle', {
    target_stock_unit_id: stockUnitId,
    expected_version: version,
    target_fields: fields,
  });
  if (error) throw error;
  return data;
}

export async function moveStockUnitToFleet(
  stockUnitId: string,
  registration: string,
  reason: string,
) {
  const { data, error } = await createClient().rpc('move_stock_unit_to_fleet', {
    target_stock_unit_id: stockUnitId,
    target_registration_number: registration.trim() || null,
    target_reason: reason.trim(),
  });
  if (error) throw error;
  return data;
}

export async function retireFleetVehicle(
  stockUnitId: string,
  version: number,
  reason: string,
  backToSales: boolean,
) {
  const { data, error } = await createClient().rpc('retire_fleet_vehicle', {
    target_stock_unit_id: stockUnitId,
    expected_version: version,
    target_reason: reason.trim(),
    target_back_to_sales: backToSales,
  });
  if (error) throw error;
  return data;
}

const fleetDriveSchema = z.object({
  id: z.uuid(),
  status: z.string(),
  scheduled_at: z.string(),
  customer_name: text,
  consultant_name: text,
  request_id: z.uuid().nullable(),
});
export type FleetDrive = z.infer<typeof fleetDriveSchema>;

/** Booked and running drives on one fleet car (what blocks retiring it). */
export async function fetchFleetCarDrives(stockUnitId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_fleet_car_drives', {
    target_stock_unit_id: stockUnitId,
  });
  return z.array(fleetDriveSchema).parse(await readRpc(request, signal));
}

/** Takes this car off its booked drives; each drive goes back to "Waiting for a car". */
export async function releaseFleetCarDrives(
  stockUnitId: string,
  reason: string,
  driveIds: string[] | null,
) {
  const { data, error } = await createClient().rpc('release_fleet_car_drives', {
    target_stock_unit_id: stockUnitId,
    target_reason: reason.trim(),
    target_drive_ids: driveIds,
  });
  if (error) throw error;
  return z
    .object({
      released: z.array(
        z.object({
          drive_id: z.uuid(),
          request_id: z.uuid(),
          request_version: z.coerce.number().int().positive(),
        }),
      ),
    })
    .parse(data);
}

const candidateSchema = z.object({
  stock_unit_id: z.uuid(),
  vehicle: z.string(),
  color: text,
  registration_number: text,
  condition: z.string(),
  odometer_km: z.coerce.number().int().nullable(),
  insurance_expiry: text,
  puc_expiry: text,
  same_model: z.boolean().nullable(),
  same_variant: z.boolean().nullable(),
  ready: z.boolean(),
  blocker: text,
  photo_object_file_id: z.string().nullable().optional(),
  cover_image_id: z.string().nullable().optional(),
});
export type FleetCandidate = z.infer<typeof candidateSchema>;

export async function fetchFleetCandidates(requestId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_fleet_assign_candidates', {
    target_request_id: requestId,
  });
  return z
    .object({
      scheduled_at: z.string(),
      duration_minutes: count,
      candidates: z.array(candidateSchema),
    })
    .parse(await readRpc(request, signal));
}

export async function assignFleetCar(requestId: string, version: number, stockUnitId: string) {
  const { data, error } = await createClient().rpc('assign_fleet_car', {
    target_request_id: requestId,
    expected_version: version,
    target_stock_unit_id: stockUnitId,
  });
  if (error) throw error;
  return z.object({ registration_number: z.string() }).parse(data);
}

const fleetErrors: Record<string, string> = {
  FLEET_CAR_VERSION_CONFLICT: 'This car changed a moment ago. The list was refreshed.',
  FLEET_REGISTRATION_INVALID: 'A registration number is 4 to 24 letters, digits, spaces or dashes.',
  FLEET_REGISTRATION_TAKEN: 'Another fleet car already has this registration number.',
  FLEET_ODOMETER_BACKWARDS: 'The odometer cannot go below the last reading.',
  FLEET_CAR_RETIRED: 'This car has left the fleet.',
  FLEET_REASON_REQUIRED: 'Give a reason of at least 5 characters.',
  FLEET_CAR_HAS_DRIVES: 'This car has test drives booked. Move them to another car first.',
  FLEET_DRIVE_ON_ROAD: 'One of these drives is on the road now. Wait until it ends.',
  ONLY_FREE_SALES_CAR_CAN_JOIN_FLEET: 'Only a free sales car (Available) can join the fleet.',
  INVENTORY_LEAD_REQUIRED: 'Only the Inventory Manager can do this.',
  FLEET_CAR_NOT_READY: 'That car is not ready. Update its condition first.',
  FLEET_CAR_REGISTRATION_MISSING: 'That car has no registration number recorded.',
  FLEET_CAR_PAPERS_EXPIRED: 'That car’s insurance or PUC will have expired by the drive date.',
  FLEET_CAR_NOT_AVAILABLE: 'That car is not in this branch’s fleet.',
  TEST_DRIVE_VEHICLE_SCHEDULE_CONFLICT:
    'That car is already booked for another drive at this time.',
  TEST_DRIVE_NOT_SCHEDULED: 'This test drive is no longer scheduled.',
  INVENTORY_REQUEST_VERSION_CONFLICT: 'This request changed a moment ago. The list was refreshed.',
  INVENTORY_REQUEST_NOT_OPEN: 'This request is already closed.',
};

export function fleetErrorText(error: unknown) {
  const message = (error as { message?: string } | null)?.message ?? '';
  return fleetErrors[message] ?? 'That did not work. Refresh and try again.';
}
