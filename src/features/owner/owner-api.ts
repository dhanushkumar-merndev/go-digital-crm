'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import type { PerformanceDateRange } from '@/lib/performance-date-range';
import {
  AGGREGATE_REALTIME_MIN_INTERVAL_MS,
  DASHBOARD_QUERY_GC_TIME_MS,
  DASHBOARD_QUERY_STALE_TIME_MS,
} from '@/lib/query/cache-policy';
import { fetchCachedAggregate } from '@/lib/query/cached-dashboard-api';
import { useTenantRealtimeInvalidation } from '@/lib/realtime/use-realtime-invalidation';
import { createClient } from '@/lib/supabase/client';

export const ownerMeasures = [
  'leads',
  'lost',
  'test_drives',
  'bookings',
  'booking_value',
  'retailed',
  'retail_value',
  'cancelled',
  'delivered',
  'collected',
] as const;
export type OwnerMeasure = (typeof ownerMeasures)[number];

const number = z.coerce.number();
/** The server leaves out what did not happen; the page reads it as 0. */
const measuresSchema = z.object(
  Object.fromEntries(ownerMeasures.map((key) => [key, number.default(0)])) as Record<
    OwnerMeasure,
    z.ZodDefault<typeof number>
  >,
);
export type OwnerMeasures = z.infer<typeof measuresSchema>;
const period = z.object({ from: z.string(), to: z.string() });

const overviewSchema = z.object({
  periods: z.object({ current: period, previous: period, last_year: period }),
  totals: z.object({
    current: measuresSchema,
    previous: measuresSchema,
    last_year: measuresSchema,
  }),
  response_minutes: number.nullable(),
  daily: z.array(z.object({ day: z.string() }).and(measuresSchema)),
  months: z.array(z.object({ month: z.string() }).and(measuresSchema)),
  funnel: z.object({
    leads: number,
    contacted: number,
    sales: number,
    test_drive: number,
    quotation: number,
    booking: number,
    delivered: number,
  }),
  month: z.object({
    start: z.string(),
    day: number,
    days: number,
    target_units: number,
    booked: number,
  }),
  branches: z.array(
    z.object({
      branch_id: z.uuid(),
      branch: z.string(),
      code: z.string().nullable(),
      current: measuresSchema,
      previous: measuresSchema,
      cohort_leads: number,
      cohort_booked: number,
      response_minutes: number.nullable(),
      target_units: number,
      month_booked: number,
    }),
  ),
});
export type OwnerOverview = z.infer<typeof overviewSchema>;

const conversionRow = z.object({
  name: z.string(),
  leads: number,
  test_drives: number,
  bookings: number,
  lost: number,
});
const discountRow = z.object({ name: z.string(), cars: number, average: number, total: number });
const salesSchema = z.object({
  sources: z.array(conversionRow),
  models: z.array(conversionRow),
  models_missing: number,
  lost_reasons: z.array(z.object({ name: z.string(), leads: number })),
  lost_months: z.array(z.object({ month: z.string(), reason: z.string(), leads: number })),
  consultants: z.array(
    z.object({ user_id: z.uuid().nullable(), name: z.string(), bookings: number, value: number }),
  ),
  discounts: z.object({
    total: number,
    cars: number,
    models: z.array(discountRow),
    people: z.array(discountRow),
  }),
  overdue: z.object({
    total: number,
    people: z.array(z.object({ name: z.string(), followups: number, oldest_days: number })),
  }),
});
export type OwnerSales = z.infer<typeof salesSchema>;

const waiting = z.object({
  count: number,
  oldest_days: number.nullable().optional(),
  value: number.optional(),
});
const attentionSchema = z.object({
  late_cars: waiting,
  no_car: waiting,
  old_stock: waiting,
  complaints: waiting,
  approvals: waiting,
  followups: waiting,
  unanswered: waiting,
  low_reviews: waiting,
  credits: z.object({ balance: number, used_30_days: number }),
  incidents: z.array(z.object({ title: z.string(), detail: z.string().nullable() })),
});
export type OwnerAttention = z.infer<typeof attentionSchema>;

const bandAmount = z.object({ band: z.string(), open: number, delivered: number });
const moneySchema = z.object({
  modes: z.array(z.object({ name: z.string(), amount: number, count: number })),
  due: z.object({
    open: number,
    open_cars: number,
    delivered: number,
    delivered_cars: number,
    bands: z.array(bandAmount),
    branches: z.array(
      z.object({ branch_id: z.uuid(), name: z.string(), open: number, delivered: number }),
    ),
  }),
  loans: z.object({
    amount: number,
    count: number,
    bands: z.array(z.object({ band: z.string(), amount: number, count: number })),
  }),
  cancelled: z.object({
    count: number,
    value: number,
    reasons: z.array(z.object({ name: z.string(), count: number, value: number })),
    months: z.array(z.object({ month: z.string(), count: number, value: number })),
  }),
  payouts: z.object({
    expected: number,
    received: number,
    pending: number,
    months: z.array(
      z.object({
        month: z.string(),
        finance_expected: number,
        finance_received: number,
        insurance_expected: number,
        insurance_received: number,
      }),
    ),
    parties: z.array(
      z.object({ kind: z.string(), name: z.string(), pending: number, cases: number }),
    ),
  }),
});
export type OwnerMoney = z.infer<typeof moneySchema>;

const stockSchema = z.object({
  cars: number,
  value: number,
  average_days: number.nullable(),
  over_60: number,
  over_60_value: number,
  over_90: number,
  over_90_value: number,
  sold_90: number,
  waiting: number,
  status: z.array(z.object({ name: z.string(), cars: number })),
  branches: z.array(
    z.object({
      branch_id: z.uuid(),
      name: z.string(),
      cars: number,
      bands: z.record(z.string(), number),
    }),
  ),
  models: z.array(
    z.object({
      name: z.string(),
      cars: number,
      average_days: number,
      old: number,
      sold: number,
      waiting: number,
    }),
  ),
});
export type OwnerStock = z.infer<typeof stockSchema>;

const operationsSchema = z.object({
  departments: z.array(
    z.object({
      key: z.string(),
      open: number,
      late: number,
      not_taken: number,
      opened: number,
      finished: number,
      finished_before: number,
      days: number.nullable(),
      days_before: number.nullable(),
      stages: z.array(
        z.object({ stage: z.string(), count: number, days: number.nullable(), late: number }),
      ),
    }),
  ),
  branches: z.array(
    z.object({ branch_id: z.uuid(), name: z.string(), open: number, late: number }),
  ),
});
export type OwnerOperations = z.infer<typeof operationsSchema>;

const deliverySpan = z.object({
  cars: number,
  days: number.nullable(),
  promised: number,
  on_time: number,
});
const deliveriesSchema = z.object({
  periods: z.object({ current: deliverySpan, previous: deliverySpan, last_year: deliverySpan }),
  waiting: number,
  late: number,
  no_date: number,
  reasons: z.array(z.object({ key: z.string(), cars: number, late: number })),
  bands: z.array(z.object({ band: z.string(), cars: number })),
  next: z.array(z.object({ day: z.string(), cars: number, ready: number })),
  months: z.array(z.object({ month: z.string(), cars: number, days: number.nullable() })),
  branches: z.array(
    z.object({
      branch_id: z.uuid(),
      name: z.string(),
      waiting: number,
      late: number,
      days: number.nullable(),
    }),
  ),
});
export type OwnerDeliveries = z.infer<typeof deliveriesSchema>;

const addonSpan = z.object({
  cars: number,
  finance: number,
  insurance: number,
  accessories: number,
  exchange: number,
});
const addonsSchema = z.object({
  periods: z.object({
    current: addonSpan.extend({ accessory_value: number, nothing: number }),
    previous: addonSpan.extend({ accessory_value: number, nothing: number }),
  }),
  counter: z.object({ sales: number, value: number }),
  months: z.array(addonSpan.extend({ month: z.string() })),
  branches: z.array(addonSpan.extend({ name: z.string() })),
  people: z.array(
    z.object({ user_id: z.uuid().nullable(), name: z.string(), cars: number, addons: number }),
  ),
});
export type OwnerAddons = z.infer<typeof addonsSchema>;

const feelingSpan = z.object({
  answered: number,
  score: number.nullable(),
  happy: number,
  unhappy: number,
  reviews: number,
  rating: number.nullable(),
  google: number,
  complaints: number,
});
const customersSchema = z.object({
  periods: z.object({ current: feelingSpan, previous: feelingSpan }),
  stars: z.array(z.object({ stars: number, reviews: number })),
  branches: z.array(
    z.object({
      branch_id: z.uuid(),
      name: z.string(),
      rating: number.nullable(),
      reviews: number,
      complaints: number,
      late: number,
    }),
  ),
  months: z.array(
    z.object({
      month: z.string(),
      score: number.nullable(),
      rating: number.nullable(),
      opened: number,
      solved: number,
    }),
  ),
  complaints: z.object({
    open: number,
    late: number,
    days: number.nullable(),
    categories: z.array(z.object({ name: z.string(), open: number, total: number })),
    causes: z.array(z.object({ name: z.string(), cases: number })),
  }),
  renewals: z.array(z.object({ status: z.string(), cases: number })),
  renewals_late: number,
});
export type OwnerCustomers = z.infer<typeof customersSchema>;

const peopleSchema = z.object({
  people: z.array(
    z.object({
      user_id: z.uuid(),
      name: z.string(),
      role: z.string(),
      away: z.boolean(),
      leads: number,
      calls: number,
      connected: number,
      followups: number,
      on_time: number,
      overdue: number,
      drives: number,
      bookings: number,
      value: number,
      bookings_before: number,
    }),
  ),
  away: z.array(z.object({ name: z.string(), until: z.string() })),
  orphans: number,
});
export type OwnerPeople = z.infer<typeof peopleSchema>;

const marketingSpan = z.object({
  spend: number.nullable(),
  clicks: number.nullable(),
  leads: number,
  bookings: number,
  paid_leads: number,
  paid_bookings: number,
});
const marketingSchema = z.object({
  connected: z.boolean(),
  periods: z.object({ current: marketingSpan, previous: marketingSpan }),
  daily: z.array(z.object({ day: z.string(), spend: number.nullable(), leads: number })),
  sources: z.array(
    z.object({ name: z.string(), leads: number, bookings: number, spend: number.nullable() }),
  ),
  campaigns: z.array(z.object({ name: z.string(), leads: number, bookings: number })),
  spenders: z.array(z.object({ name: z.string(), platform: z.string(), spend: number })),
});
export type OwnerMarketing = z.infer<typeof marketingSchema>;

const recordsSchema = z.object({
  total: number,
  rows: z.array(
    z.object({
      id: z.string(),
      customer_id: z.string().nullable(),
      name: z.string(),
      detail: z.string().nullable(),
      branch: z.string().nullable(),
      owner: z.string().nullable(),
      at: z.string().nullable(),
      amount: number.nullable(),
      status: z.string().nullable(),
    }),
  ),
});

export type OwnerRecordKind =
  | 'leads'
  | 'source'
  | 'model'
  | 'lost'
  | 'unanswered'
  | 'test_drives'
  | 'bookings'
  | 'retailed'
  | 'cancelled'
  | 'consultant'
  | 'delivered'
  | 'collected'
  | 'late_cars'
  | 'no_car'
  | 'old_stock'
  | 'complaints'
  | 'approvals'
  | 'followups'
  | 'low_reviews'
  | 'mode'
  | 'due'
  | 'loans'
  | 'cancelled_on'
  | 'payouts'
  | 'stock'
  | 'operations'
  | 'pending_cars'
  | 'addons'
  | 'reviews'
  | 'scores'
  | 'open_complaints'
  | 'renewals'
  | 'person_overdue'
  | 'orphans'
  | 'campaign';

async function call<T>(
  name: string,
  params: Record<string, unknown>,
  schema: z.ZodType<T>,
  signal?: AbortSignal,
) {
  const request = createClient().rpc(name, params);
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return schema.parse(data);
}

const timing = {
  staleTime: DASHBOARD_QUERY_STALE_TIME_MS,
  gcTime: DASHBOARD_QUERY_GC_TIME_MS,
  placeholderData: keepPreviousData,
} as const;

function useRanged<T>(
  resource: 'owner-overview' | 'owner-sales',
  rpc: string,
  schema: z.ZodType<T>,
  range: PerformanceDateRange,
  branchId: string | null,
) {
  const scope = workspaceQueryScope(useWorkspaceSession());
  const params = { target_from: range.from, target_to: range.to, target_branch_id: branchId };
  return useQuery({
    queryKey: [resource, ...scope, range.from, range.to, branchId ?? 'all'],
    queryFn: ({ signal }) =>
      fetchCachedAggregate({
        resource,
        schema,
        params,
        signal,
        direct: () => call(rpc, params, schema, signal),
      }),
    ...timing,
  });
}

export const useOwnerOverview = (range: PerformanceDateRange, branchId: string | null) =>
  useRanged('owner-overview', 'get_owner_overview', overviewSchema, range, branchId);

export const useOwnerSales = (range: PerformanceDateRange, branchId: string | null) =>
  useRanged('owner-sales', 'get_owner_sales', salesSchema, range, branchId);

/** One call for one page; quick enough to need no server cache. */
function useOwnerPage<T>(
  key: string,
  schema: z.ZodType<T>,
  range: PerformanceDateRange | null,
  branchId: string | null,
) {
  const scope = workspaceQueryScope(useWorkspaceSession());
  return useQuery({
    queryKey: ['owner-page', ...scope, key, range?.from ?? '', range?.to ?? '', branchId ?? 'all'],
    queryFn: ({ signal }) =>
      call(
        `get_owner_${key}`,
        {
          ...(range ? { target_from: range.from, target_to: range.to } : {}),
          target_branch_id: branchId,
        },
        schema,
        signal,
      ),
    ...timing,
  });
}

export const useOwnerMoney = (range: PerformanceDateRange, branchId: string | null) =>
  useOwnerPage('money', moneySchema, range, branchId);
/** Stock is what stands in the yard now, so it has no period. */
export const useOwnerStock = (branchId: string | null) =>
  useOwnerPage('stock', stockSchema, null, branchId);
export const useOwnerOperations = (range: PerformanceDateRange, branchId: string | null) =>
  useOwnerPage('operations', operationsSchema, range, branchId);
export const useOwnerDeliveries = (range: PerformanceDateRange, branchId: string | null) =>
  useOwnerPage('deliveries', deliveriesSchema, range, branchId);

export const useOwnerAddons = (range: PerformanceDateRange, branchId: string | null) =>
  useOwnerPage('addons', addonsSchema, range, branchId);
export const useOwnerCustomers = (range: PerformanceDateRange, branchId: string | null) =>
  useOwnerPage('customers', customersSchema, range, branchId);
export const useOwnerPeople = (range: PerformanceDateRange, branchId: string | null) =>
  useOwnerPage('people', peopleSchema, range, branchId);
export const useOwnerMarketing = (range: PerformanceDateRange, branchId: string | null) =>
  useOwnerPage('marketing', marketingSchema, range, branchId);

export function useOwnerAttention(branchId: string | null) {
  const scope = workspaceQueryScope(useWorkspaceSession());
  return useQuery({
    queryKey: ['owner-attention', ...scope, branchId ?? 'all'],
    queryFn: ({ signal }) =>
      call('get_owner_attention', { target_branch_id: branchId }, attentionSchema, signal),
    ...timing,
  });
}

export function useOwnerRecords(input: {
  kind: OwnerRecordKind;
  value?: string | null;
  range: PerformanceDateRange;
  branchId: string | null;
  page: number;
}) {
  const scope = workspaceQueryScope(useWorkspaceSession());
  return useQuery({
    queryKey: ['owner-records', ...scope, input],
    queryFn: ({ signal }) =>
      call(
        'get_owner_records',
        {
          target_kind: input.kind,
          target_from: input.range.from,
          target_to: input.range.to,
          target_branch_id: input.branchId,
          target_value: input.value ?? null,
          target_page: input.page,
        },
        recordsSchema,
        signal,
      ),
    staleTime: DASHBOARD_QUERY_STALE_TIME_MS,
    placeholderData: keepPreviousData,
  });
}

/** Every owner page refreshes when leads, sales or department work changes. */
export function useOwnerRealtime() {
  const session = useWorkspaceSession();
  const scope = workspaceQueryScope(session);
  useTenantRealtimeInvalidation(
    session?.organizationId,
    (['leads', 'work', 'sales', 'operations'] as const).map((resource) => ({
      resource,
      queryKeys: (['owner-overview', 'owner-sales', 'owner-attention', 'owner-page'] as const).map(
        (key) => [key, ...scope],
      ),
      minIntervalMs: AGGREGATE_REALTIME_MIN_INTERVAL_MS,
    })),
  );
}
