import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

/** Adds a note to the customer. `requestId` names the click, so a retry writes one note. */
export async function addCustomerNote(input: {
  customerId: string;
  body: string;
  requestId: string;
}) {
  const { error } = await createClient().rpc('add_customer_note', {
    target_customer_id: input.customerId,
    target_body: input.body,
    target_request_id: input.requestId,
  });
  if (error) throw error;
}

const savedSummarySchema = z
  .object({
    summary: z.string().min(1),
    generated_at: z.string(),
    generated_by_name: z.string().nullable().optional(),
  })
  .nullable();

export type CustomerAiSummary = NonNullable<z.infer<typeof savedSummarySchema>>;

export const customerAiSummaryKey = (customerId: string) =>
  ['customer-ai-summary', customerId] as const;

/** The saved AI summary of the customer, if anyone has generated one. Free to open. */
export async function fetchCustomerAiSummary(customerId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_customer_ai_summary', {
    target_customer_id: customerId,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return savedSummarySchema.parse(data ?? null);
}

const generatedEnvelopeSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    summary: z.string().min(1).max(2_000),
    generated_at: z.string(),
    credits_charged: z.coerce.number().int().nonnegative(),
  }),
});

export class CustomerAiSummaryError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** Writes a new AI summary of the customer for one AI credit and saves it for everyone. */
export async function generateCustomerAiSummary(input: { customerId: string; requestId: string }) {
  const { data, error } = await createClient().functions.invoke('customer-ai-summary', {
    body: { customer_id: input.customerId, request_id: input.requestId },
  });
  if (error) {
    // supabase-js does not read the body of a non-2xx reply; the code is in it.
    const context = (error as { context?: unknown }).context;
    const body =
      context instanceof Response
        ? ((await context
            .clone()
            .json()
            .catch(() => null)) as { error?: { code?: string } } | null)
        : null;
    throw new CustomerAiSummaryError(body?.error?.code ?? 'CUSTOMER_SUMMARY_FAILED');
  }
  return generatedEnvelopeSchema.parse(data).data;
}

export function customerAiSummaryErrorMessage(error: unknown) {
  const code = error instanceof CustomerAiSummaryError ? error.code : '';
  if (code === 'INSUFFICIENT_CREDITS') return 'Your dealership has no AI credits left.';
  if (code === 'AI_NOT_CONFIGURED') return 'AI is not set up yet. Ask your admin.';
  if (code === 'PERMISSION_DENIED') return 'You cannot open this customer.';
  return 'AI could not write the summary just now. No credit was used.';
}
