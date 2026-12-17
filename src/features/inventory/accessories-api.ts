import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { readRpc } from '@/lib/supabase/read-rpc';

/** A category key such as EXTERIOR; each dealership can add its own (migration 202612090045). */
export const accessoryCategoryEnum = z.string().regex(/^[A-Z0-9_]{2,40}$/);
export type AccessoryCategory = string;

const accessoryCategoriesSchema = z.object({
  can_add: z.boolean(),
  categories: z.array(z.object({ key: accessoryCategoryEnum, name: z.string() })),
});
export type AccessoryCategoryList = z.infer<typeof accessoryCategoriesSchema>;

export async function fetchAccessoryCategories(signal?: AbortSignal) {
  return accessoryCategoriesSchema.parse(
    await readRpc(createClient().rpc('get_accessory_categories'), signal),
  );
}

export async function addAccessoryCategory(name: string) {
  const { data, error } = await createClient().rpc('add_accessory_category', { target_name: name });
  if (error) throw new Error(error.message);
  return z.object({ key: accessoryCategoryEnum, name: z.string() }).parse(data);
}
