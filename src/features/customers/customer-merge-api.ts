import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

const cardSchema = z.object({
  id: z.uuid(),
  full_name: z.string(),
  primary_phone: z.string().nullable(),
  primary_email: z.string().nullable(),
  whatsapp_phone: z.string().nullable(),
  created_at: z.string(),
  leads: z.coerce.number(),
  bookings: z.coerce.number(),
  vehicles: z.coerce.number(),
  last_lead_at: z.string().nullable(),
  branches: z.array(z.string()),
});
export type MergeCard = z.infer<typeof cardSchema>;

const duplicatesSchema = z.object({
  total: z.coerce.number(),
  records: z.array(
    z.object({
      reasons: z.array(z.enum(['PHONE', 'EMAIL'])),
      first: cardSchema,
      second: cardSchema,
    }),
  ),
});
export type DuplicatePair = z.infer<typeof duplicatesSchema>['records'][number];

const mergesSchema = z.object({
  total: z.coerce.number(),
  records: z.array(
    z.object({
      id: z.uuid(),
      kept_id: z.uuid(),
      kept_name: z.string(),
      removed_name: z.string(),
      removed_phone: z.string().nullable(),
      reason: z.string(),
      merged_at: z.string(),
      merged_by: z.string().nullable(),
      undone_at: z.string().nullable(),
      undone_by: z.string().nullable(),
      can_undo: z.boolean(),
    }),
  ),
});
export type CustomerMerge = z.infer<typeof mergesSchema>['records'][number];

export const customerMergeKey = ['customer-merge'] as const;

export async function fetchDuplicateCustomers(
  search: string,
  page: number,
  pageSize: number,
  signal: AbortSignal,
) {
  const { data, error } = await createClient()
    .rpc('get_duplicate_customers', {
      target_search: search,
      page_number: page,
      page_size: pageSize,
    })
    .abortSignal(signal);
  if (error) throw error;
  return duplicatesSchema.parse(data);
}

export async function fetchCustomerMerges(page: number, pageSize: number, signal: AbortSignal) {
  const { data, error } = await createClient()
    .rpc('get_customer_merges', { page_number: page, page_size: pageSize })
    .abortSignal(signal);
  if (error) throw error;
  return mergesSchema.parse(data);
}

export async function mergeCustomers(input: { keepId: string; removeId: string; reason: string }) {
  const { error } = await createClient().rpc('merge_customers', {
    target_keep_id: input.keepId,
    target_remove_id: input.removeId,
    target_reason: input.reason,
  });
  if (error) throw error;
}

export async function undoCustomerMerge(mergeId: string) {
  const { error } = await createClient().rpc('undo_customer_merge', {
    target_merge_id: mergeId,
  });
  if (error) throw error;
}

export async function markNotDuplicate(firstId: string, secondId: string) {
  const { error } = await createClient().rpc('set_customers_not_duplicate', {
    target_first_id: firstId,
    target_second_id: secondId,
  });
  if (error) throw error;
}

/** The record that was kept, when this one was merged into another. */
export async function fetchMergedCustomer(customerId: string, signal: AbortSignal) {
  const { data, error } = await createClient()
    .rpc('get_merged_customer', { target_customer_id: customerId })
    .abortSignal(signal);
  if (error) throw error;
  return z.uuid().nullable().parse(data);
}
