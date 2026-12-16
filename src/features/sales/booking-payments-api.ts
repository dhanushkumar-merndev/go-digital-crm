import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

export const bookingPaymentModes = [
  'CASH',
  'UPI',
  'CARD',
  'BANK_TRANSFER',
  'CHEQUE',
  'FINANCE_DISBURSEMENT',
  'OTHER',
] as const;
/** Modes a person may record. EXCHANGE (the old car's credit) is posted only by the Exchange desk. */
export const bookingPaymentModesAll = [...bookingPaymentModes, 'EXCHANGE'] as const;
export type BookingPaymentMode = (typeof bookingPaymentModesAll)[number];

const summarySchema = z.object({
  booking_id: z.uuid(),
  payable: z.coerce.number(),
  paid: z.coerce.number(),
  balance: z.coerce.number(),
  status: z.enum(['UNPAID', 'PARTIAL', 'PAID']),
});

const paymentSchema = z.object({
  id: z.uuid(),
  amount: z.coerce.number(),
  payment_mode: z.enum(bookingPaymentModesAll),
  reference: z.string().nullable(),
  reference_file_id: z.uuid().nullable().optional(),
  notes: z.string().nullable(),
  received_at: z.string(),
  received_by_name: z.string(),
  voided: z.boolean(),
  deletion_reason: z.string().nullable(),
});

const ledgerSchema = summarySchema.extend({ payments: z.array(paymentSchema) });

export type BookingPayment = z.infer<typeof paymentSchema>;
export type BookingPaymentLedger = z.infer<typeof ledgerSchema>;

/** The server's stable error code (e.g. PAYMENT_EXCEEDS_BALANCE), or a generic one. */
export class BookingPaymentError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

function fail(error: { message?: string } | null): never {
  const code = error?.message?.match(/^[A-Z_]+$/)?.[0] ?? 'BOOKING_PAYMENT_FAILED';
  throw new BookingPaymentError(code);
}

export async function fetchBookingPayments(
  bookingId: string,
  signal?: AbortSignal,
): Promise<BookingPaymentLedger> {
  let request = createClient().rpc('get_booking_payments', { target_booking_id: bookingId });
  if (signal) request = request.abortSignal(signal);
  const { data, error } = await request;
  if (error) fail(error);
  return ledgerSchema.parse(data);
}

export async function recordBookingPayment(input: {
  bookingId: string;
  amount: number;
  mode: BookingPaymentMode;
  reference: string;
  receivedAt: string;
  notes: string;
  requestId: string;
  /** A receipt or screenshot already uploaded to this booking. */
  referenceFileId?: string | null;
}) {
  const { data, error } = await createClient().rpc('record_booking_payment', {
    target_booking_id: input.bookingId,
    target_amount: input.amount,
    target_payment_mode: input.mode,
    target_reference: input.reference || null,
    target_received_at: input.receivedAt,
    target_notes: input.notes || null,
    target_request_id: input.requestId,
    target_reference_file_id: input.referenceFileId ?? null,
  });
  if (error) fail(error);
  return summarySchema.parse(data);
}

export async function voidBookingPayment(input: { paymentId: string; reason: string }) {
  const { data, error } = await createClient().rpc('void_booking_payment', {
    target_payment_id: input.paymentId,
    target_reason: input.reason,
  });
  if (error) fail(error);
  return summarySchema.parse(data);
}
