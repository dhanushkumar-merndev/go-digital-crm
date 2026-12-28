import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

const recordSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  active: z.boolean(),
  created_at: z.string(),
  brand_id: z.uuid().optional(),
  brand_name: z.string().optional(),
  model_id: z.uuid().optional(),
  model_name: z.string().optional(),
  specifications: z.record(z.string(), z.unknown()).optional(),
  canonical_source: z.string().optional(),
  // Models carry their own photo; a variant carries its model's.
  photo_object_file_id: z.uuid().nullable().optional(),
  cover_image_id: z.uuid().nullable().optional(),
  variant_count: z.coerce.number().optional(),
  price_from: z.coerce.number().nullable().optional(),
  // numeric(14,2) arrives as a string over PostgREST, and is null until a
  // dealership loads its price list. `.nullable()` short-circuits before the
  // coercion, so a null stays null instead of becoming 0.
  ex_showroom_price: z.coerce.number().nullable().optional(),
  insurance_amount: z.coerce.number().nullable().optional(),
  registration_amount: z.coerce.number().nullable().optional(),
});
const workspaceSchema = z.object({
  records: z.array(recordSchema),
  total: z.coerce.number().int().nonnegative(),
  kpis: z.object({
    brands: z.coerce.number().int().nonnegative(),
    models: z.coerce.number().int().nonnegative(),
    variants: z.coerce.number().int().nonnegative(),
    colours: z.coerce.number().int().nonnegative().default(0),
    lead_sources: z.coerce.number().int().nonnegative(),
  }),
});
export type MasterDataCategory = 'MODELS' | 'BRANDS' | 'LEAD_SOURCES' | 'VARIANTS' | 'COLOURS';
export type MasterDataRecord = z.infer<typeof recordSchema>;

export async function fetchMasterDataWorkspace(
  category: MasterDataCategory,
  page: number,
  search: string,
  signal?: AbortSignal,
  pageSize: 25 | 50 | 100 = 25,
) {
  const request = createClient().rpc('get_master_data_workspace', {
    target_category: category,
    target_page: page,
    target_page_size: pageSize,
    target_search: search.trim().slice(0, 100) || null,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return workspaceSchema.parse(data);
}

export async function setMasterDataActive(
  category: MasterDataCategory,
  id: string,
  active: boolean,
) {
  const { error } = await createClient().rpc('set_master_data_active', {
    target_category: category,
    target_id: id,
    target_active: active,
  });
  if (error) throw error;
}

export async function setVehicleModelPhoto(modelId: string, objectFileId: string | null) {
  const { error } = await createClient().rpc('set_vehicle_model_photo', {
    target_model_id: modelId,
    target_photo_object_file_id: objectFileId,
  });
  if (error) throw error;
}

export async function saveVehicleMaster(input: {
  category: Exclude<MasterDataCategory, 'LEAD_SOURCES'>;
  id?: string;
  parentId?: string;
  name: string;
  specifications?: Record<string, unknown>;
  active: boolean;
}) {
  const { data, error } = await createClient().rpc('save_vehicle_master', {
    target_category: input.category,
    target_id: input.id ?? null,
    target_parent_id: input.parentId || null,
    target_name: input.name.trim(),
    target_specifications: input.specifications ?? {},
    target_active: input.active,
  });
  if (error) throw error;
  return recordSchema.parse(data);
}

export async function setVariantPricing(input: {
  variantId: string;
  exShowroomPrice: number | null;
  insuranceAmount: number | null;
  registrationAmount: number | null;
}) {
  const { data, error } = await createClient().rpc('set_variant_pricing', {
    target_variant_id: input.variantId,
    target_ex_showroom_price: input.exShowroomPrice,
    target_insurance_amount: input.insuranceAmount,
    target_registration_amount: input.registrationAmount,
  });
  if (error) throw error;
  return data;
}

export async function fetchVehicleColourOptions(search: string, signal?: AbortSignal) {
  const request = createClient()
    .from('vehicle_colours')
    .select('id,name')
    .eq('active', true)
    .ilike('name', `%${search.trim().slice(0, 80)}%`)
    .order('name')
    .order('id')
    .limit(25);
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return z.array(z.object({ id: z.uuid(), name: z.string() })).parse(data);
}

export async function upsertMasterModel(input: {
  id?: string;
  brandId: string;
  name: string;
  active?: boolean;
}): Promise<{ id: string; brand_id: string; name: string; active: boolean }> {
  const { data, error } = await createClient().rpc('upsert_master_model', {
    target_id: input.id ?? null,
    target_brand_id: input.brandId,
    target_name: input.name,
    target_active: input.active ?? true,
  });
  if (error) throw error;
  return z
    .object({
      id: z.uuid(),
      brand_id: z.uuid(),
      name: z.string(),
      active: z.boolean(),
    })
    .parse(data);
}

export async function upsertMasterVariant(input: {
  id?: string;
  modelId: string;
  name: string;
  specifications?: Record<string, unknown>;
  active?: boolean;
}): Promise<{ id: string; model_id: string; name: string; active: boolean }> {
  const { data, error } = await createClient().rpc('upsert_master_variant', {
    target_id: input.id ?? null,
    target_model_id: input.modelId,
    target_name: input.name,
    target_specifications: input.specifications ?? {},
    target_active: input.active ?? true,
  });
  if (error) throw error;
  return z
    .object({
      id: z.uuid(),
      model_id: z.uuid(),
      name: z.string(),
      active: z.boolean(),
    })
    .parse(data);
}
