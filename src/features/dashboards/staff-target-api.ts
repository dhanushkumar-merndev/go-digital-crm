import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

/** Monthly per-person targets (owner decision 2026-12-11). Telecallers get Enquiry only. */
export const staffTargetMetrics = [
  'ENQUIRY',
  'BOOKING',
  'RETAIL',
  'TEST_DRIVE',
  'EXCHANGE',
  'FINANCE',
  'INSURANCE',
] as const;
export type StaffTargetMetric = (typeof staffTargetMetrics)[number];

export const staffTargetMetricLabels: Record<StaffTargetMetric, string> = {
  ENQUIRY: 'Enquiry',
  BOOKING: 'Booking',
  RETAIL: 'Retail',
  TEST_DRIVE: 'Test drive',
  EXCHANGE: 'Exchange',
  FINANCE: 'Finance',
  INSURANCE: 'Insurance',
};

/** What each actual counts, shown as a tooltip on the column. */
export const staffTargetMetricHelp: Record<StaffTargetMetric, string> = {
  ENQUIRY:
    'Consultant: leads assigned or handed to them this month. Telecaller: leads they transferred to Sales.',
  BOOKING: 'Bookings made this month (cancelled ones are not counted).',
  RETAIL: 'Bookings fully paid this month: recorded payments reached the quotation price.',
  TEST_DRIVE: 'Test drives completed this month.',
  EXCHANGE: 'Exchange cases accepted this month on their customers.',
  FINANCE: 'Loans disbursed this month on their bookings.',
  INSURANCE: 'Insurance policies issued this month on their bookings.',
};

const cellSchema = z.object({
  target: z.coerce.number().nonnegative(),
  actual: z.coerce.number().nonnegative(),
});

const personSchema = z.object({
  user_id: z.uuid(),
  full_name: z.string(),
  kind: z.enum(['SALES_CONSULTANT', 'TELECALLER']),
  team_id: z.uuid(),
  team_name: z.string(),
  branch_id: z.uuid(),
  branch_name: z.string(),
  metrics: z.partialRecord(z.enum(staffTargetMetrics), cellSchema),
  handoffs: z
    .object({
      transferred: z.coerce.number(),
      with_sales: z.coerce.number(),
      test_drive: z.coerce.number(),
      quotation: z.coerce.number(),
      booked: z.coerce.number(),
      retailed: z.coerce.number(),
      lost: z.coerce.number(),
    })
    .nullable(),
});

const reportSchema = z.object({
  month: z.string(),
  can_edit: z.boolean(),
  own_only: z.boolean(),
  branches: z.array(z.object({ id: z.uuid(), name: z.string() })),
  teams: z.array(z.object({ id: z.uuid(), name: z.string(), branch_id: z.uuid() })),
  people: z.array(personSchema),
});

export type StaffTargetReport = z.infer<typeof reportSchema>;
export type StaffTargetPerson = z.infer<typeof personSchema>;

export async function fetchStaffTargetReport(
  input: { month: string; branchId: string | null; teamId: string | null },
  signal?: AbortSignal,
): Promise<StaffTargetReport> {
  let request = createClient().rpc('get_staff_target_report', {
    target_month: `${input.month}-01`,
    target_branch_id: input.branchId,
    target_team_id: input.teamId,
    target_timezone: 'Asia/Kolkata',
  });
  if (signal) request = request.abortSignal(signal);
  const { data, error } = await request;
  if (error) throw error;
  return reportSchema.parse(data);
}

export async function saveStaffTargets(input: {
  month: string;
  rows: Array<{ userId: string; metric: StaffTargetMetric; value: number }>;
  requestId: string;
}) {
  const { data, error } = await createClient().rpc('save_staff_targets', {
    target_month: `${input.month}-01`,
    target_rows: input.rows.map((row) => ({
      user_id: row.userId,
      metric: row.metric,
      value: row.value,
    })),
    target_request_id: input.requestId,
  });
  if (error) throw error;
  return z.object({ month: z.string(), changed: z.number() }).parse(data);
}

/** A safe sentence for a refused save; the server sends stable codes. */
export function staffTargetErrorMessage(error: unknown) {
  const code = error instanceof Error ? error.message : '';
  if (code.includes('TELECALLER_TARGET_ENQUIRY_ONLY'))
    return 'Telecallers have an Enquiry target only.';
  if (code.includes('STAFF_TARGET_USER_OUT_OF_SCOPE'))
    return 'One of these people is no longer in a team you manage. Refresh and try again.';
  if (code.includes('STAFF_TARGET_MONTH_OUT_OF_RANGE'))
    return 'Targets can be set from last month up to a year ahead.';
  if (code.includes('INVALID_STAFF_TARGET_VALUE'))
    return 'Targets are whole numbers from 0 to 100,000.';
  if (code.includes('STAFF_TARGET_ASSIGN_REQUIRED'))
    return 'Only a Team Manager or Sales Manager can set targets.';
  return 'The targets could not be saved. Try again.';
}
