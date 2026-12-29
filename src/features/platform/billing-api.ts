import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

const money = z.coerce.number();
const count = z.coerce.number().int();

export const billingStates = ['ALL', 'LATE', 'DUE', 'PAID', 'TRIAL', 'NOT_SET'] as const;
export type BillingState = (typeof billingStates)[number];
export const paymentMethods = {
  BANK: 'Bank transfer',
  UPI: 'UPI',
  CHEQUE: 'Cheque',
  CARD: 'Card',
  CASH: 'Cash',
  OTHER: 'Other',
} as const;
export type PaymentMethod = keyof typeof paymentMethods;

const overviewSchema = z.object({
  received_this_month: money,
  received_last_month: money,
  monthly_value: money,
  late: money,
  due: money,
  counts: z.object({
    all: count,
    late: count,
    due: count,
    paid: count,
    trial: count,
    not_set: count,
  }),
  months: z.array(z.object({ month: z.string(), received: money, billed: money })),
  late_list: z.array(
    z.object({ organization_id: z.uuid(), name: z.string(), amount: money, days: count }),
  ),
  plans: z.array(z.object({ name: z.string(), dealerships: count, monthly_value: money })),
});
export type BillingOverview = z.infer<typeof overviewSchema>;

const rowSchema = z.object({
  organization_id: z.uuid(),
  name: z.string(),
  org_status: z.string(),
  plan_name: z.string().nullable(),
  cycle: z.enum(['MONTHLY', 'YEARLY']).nullable(),
  price: money.nullable(),
  special: z.boolean(),
  trial_ends_on: z.string().nullable(),
  next_bill_on: z.string().nullable(),
  owed: money,
  late: money,
  late_since: z.string().nullable(),
  next_due: z.string().nullable(),
  last_paid_on: z.string().nullable(),
  paid_total: money,
  state: z.enum(['LATE', 'DUE', 'PAID', 'TRIAL', 'NOT_SET']),
});
export type BillingRow = z.infer<typeof rowSchema>;

export const billSchema = z.object({
  id: z.uuid(),
  title: z.string(),
  kind: z.enum(['PLAN', 'OTHER']),
  period_start: z.string().nullable(),
  period_end: z.string().nullable(),
  amount: money,
  paid: money,
  due_on: z.string(),
  state: z.enum(['CANCELLED', 'PAID', 'LATE', 'PARTLY_PAID', 'DUE']),
  cancel_reason: z.string().nullable(),
  payments: z.array(
    z.object({
      id: z.uuid(),
      amount: money,
      paid_on: z.string(),
      method: z.enum(['BANK', 'UPI', 'CHEQUE', 'CARD', 'CASH', 'OTHER']),
      reference: z.string().nullable(),
      bill_number: z.string().nullable(),
      reversed: z.boolean(),
      reverse_reason: z.string().nullable(),
      recorded_by: z.string().nullable(),
    }),
  ),
});
export type PlatformBill = z.infer<typeof billSchema>;

const detailSchema = z.object({
  organization_id: z.uuid(),
  name: z.string(),
  plan: z.string().nullable(),
  plan_monthly: money.nullable(),
  plan_yearly: money.nullable(),
  cycle: z.enum(['MONTHLY', 'YEARLY']),
  special_price: money.nullable(),
  price: money.nullable(),
  trial_ends_on: z.string().nullable(),
  next_bill_on: z.string().nullable(),
  note: z.string().nullable(),
  version: count,
  started_on: z.string(),
  bills: z.array(billSchema),
});
export type BillingDetail = z.infer<typeof detailSchema>;

const myBillsSchema = z.object({
  plan: z.string().nullable(),
  cycle: z.enum(['MONTHLY', 'YEARLY']).nullable(),
  price: money.nullable(),
  trial_ends_on: z.string().nullable(),
  next_bill_on: z.string().nullable(),
  bills: z.array(billSchema),
});

const profitSchema = z.object({
  from: z.string(),
  months: count,
  totals: z.object({
    paid: money,
    calling: money,
    call_cost: money,
    email_cost: money,
    left: money,
    ai_credits: money,
    calls_waiting: count,
    emails: count,
  }),
  own_cost: money,
  rows: z.array(
    z.object({
      organization_id: z.uuid(),
      name: z.string(),
      paid: money,
      calling: money,
      call_cost: money,
      calls_waiting: count,
      emails: count,
      email_cost: money,
      ai_credits: money,
      left: money,
    }),
  ),
  trend: z.array(z.object({ month: z.string(), income: money, cost: money })),
});
export type PlatformProfit = z.infer<typeof profitSchema>;

/** Everything about bills starts with this key, so one change refreshes all of it. */
export const billingKey = ['platform-billing'] as const;

async function call<T>(
  schema: z.ZodType<T>,
  name: string,
  args: Record<string, unknown> = {},
  signal?: AbortSignal,
) {
  const request = createClient().rpc(name, args);
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return schema.parse(data);
}

export const useBillingOverview = () =>
  useQuery({
    queryKey: [...billingKey, 'overview'],
    queryFn: ({ signal }) => call(overviewSchema, 'get_platform_billing_overview', {}, signal),
    staleTime: 60_000,
  });

export const useBillingPage = (search: string, state: BillingState, page: number) =>
  useQuery({
    queryKey: [...billingKey, 'page', search, state, page],
    queryFn: ({ signal }) =>
      call(
        z.object({ total: count, rows: z.array(rowSchema) }),
        'get_platform_billing_page',
        { target_search: search || null, target_state: state, target_page: page },
        signal,
      ),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });

export const useBillingDetail = (organizationId: string | null) =>
  useQuery({
    queryKey: [...billingKey, 'detail', organizationId],
    queryFn: ({ signal }) =>
      call(
        detailSchema,
        'get_platform_billing_detail',
        { target_organization_id: organizationId },
        signal,
      ),
    enabled: Boolean(organizationId),
    staleTime: 60_000,
  });

export const useMyPlatformBills = (enabled: boolean) =>
  useQuery({
    queryKey: ['my-platform-bills'],
    queryFn: ({ signal }) => call(myBillsSchema, 'get_my_platform_bills', {}, signal),
    enabled,
    staleTime: 60_000,
  });

export const usePlatformProfit = (months: number) =>
  useQuery({
    queryKey: [...billingKey, 'profit', months],
    queryFn: ({ signal }) =>
      call(profitSchema, 'get_platform_profit', { target_months: months }, signal),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });

const anything = z.unknown();
export const saveBillingSettings = (input: {
  organizationId: string;
  cycle: 'MONTHLY' | 'YEARLY';
  specialPrice: number | null;
  trialEndsOn: string | null;
  nextBillOn: string | null;
  note: string;
  version: number;
  reason: string;
}) =>
  call(anything, 'save_organization_billing', {
    target_organization_id: input.organizationId,
    target_cycle: input.cycle,
    target_special_price: input.specialPrice,
    target_trial_ends_on: input.trialEndsOn,
    target_next_bill_on: input.nextBillOn,
    target_note: input.note,
    expected_version: input.version,
    target_reason: input.reason,
  });
export const addBill = (input: {
  organizationId: string;
  title: string;
  amount: number;
  dueOn: string;
  requestId: string;
}) =>
  call(anything, 'add_platform_bill', {
    target_organization_id: input.organizationId,
    target_title: input.title,
    target_amount: input.amount,
    target_due_on: input.dueOn,
    target_request_id: input.requestId,
  });
export const cancelBill = (billId: string, reason: string) =>
  call(anything, 'cancel_platform_bill', { target_bill_id: billId, target_reason: reason });
export const recordPayment = (input: {
  billId: string;
  amount: number;
  paidOn: string;
  method: PaymentMethod;
  reference: string;
  billNumber: string;
  requestId: string;
}) =>
  call(anything, 'record_platform_payment', {
    target_bill_id: input.billId,
    target_amount: input.amount,
    target_paid_on: input.paidOn,
    target_method: input.method,
    target_reference: input.reference,
    target_bill_number: input.billNumber,
    target_request_id: input.requestId,
  });
export const reversePayment = (paymentId: string, reason: string) =>
  call(anything, 'reverse_platform_payment', {
    target_payment_id: paymentId,
    target_reason: reason,
  });

export const billingErrors: Record<string, string> = {
  BILLING_CHANGED: 'Someone changed this just now. Close it, open it again and check.',
  INVALID_BILLING_SETTINGS:
    'Check the dates and the price. The first bill must be after the trial.',
  INVALID_BILL: 'Check the name, amount and due date.',
  INVALID_PAYMENT: 'Check the amount and the date. The date cannot be in the future.',
  PAYMENT_ABOVE_BILL: 'This is more than what is left on the bill.',
  BILL_CANCELLED: 'This bill was cancelled.',
  BILL_HAS_PAYMENTS: 'Take back its payments first, then cancel the bill.',
  PLATFORM_ADMIN_REQUIRED: 'Sign in again as Super Admin, then retry.',
};

export function monthLabel(month: string) {
  return new Date(`${month}-01T00:00:00Z`).toLocaleDateString('en-IN', {
    month: 'short',
    year: '2-digit',
    timeZone: 'UTC',
  });
}
