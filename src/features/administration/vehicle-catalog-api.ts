import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

/**
 * Global vehicle catalog (migration 202611300002). Dealerships submit vehicles, Super Admin
 * verifies them, and a verified entry can be added to a dealership's own models. Other
 * dealerships never see who published an entry: the API returns no owner for them.
 */
export const catalogStatuses = [
  'DRAFT',
  'SUBMITTED',
  'CHANGES_REQUESTED',
  'APPROVED',
  'REJECTED',
] as const;
export type CatalogStatus = (typeof catalogStatuses)[number];
export type CatalogScope = 'VERIFIED' | 'MINE' | 'REVIEW';

const catalogRowSchema = z.object({
  id: z.uuid(),
  brand_name: z.string(),
  model_name: z.string(),
  body_type: z.string().nullable(),
  description: z.string().nullable(),
  status: z.enum(catalogStatuses),
  visibility: z.enum(['PUBLIC', 'PRIVATE']),
  verified: z.boolean(),
  review_note: z.string().nullable(),
  submitted_at: z.string().nullable(),
  approved_at: z.string().nullable(),
  updated_at: z.string(),
  version: z.number().int(),
  added_by_platform: z.boolean(),
  dealership_name: z.string().nullable(),
  variant_count: z.coerce.number(),
  colour_count: z.coerce.number(),
  image_count: z.coerce.number(),
  cover_image_id: z.uuid().nullable(),
  added_to_my_models: z.boolean().optional(),
});
export type CatalogRow = z.infer<typeof catalogRowSchema>;

const pageSchema = z.object({
  records: z.array(catalogRowSchema),
  total: z.coerce.number(),
  counts: z.record(z.string(), z.coerce.number()).nullable().optional(),
});

const catalogVariantSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  specifications: z.record(z.string(), z.unknown()),
});
const catalogEntrySchema = catalogRowSchema.extend({
  variants: z.array(catalogVariantSchema),
  colours: z.array(z.object({ id: z.uuid(), name: z.string(), hex: z.string().nullable() })),
  images: z.array(z.object({ id: z.uuid(), mime_type: z.string() })),
  my_model_id: z.uuid().nullable(),
  can_edit: z.boolean(),
  can_submit: z.boolean(),
  can_review: z.boolean(),
  can_set_visibility: z.boolean(),
  can_delete: z.boolean(),
  can_add_to_my_models: z.boolean(),
});
export type CatalogEntry = z.infer<typeof catalogEntrySchema>;

export type CatalogDraft = {
  brand_name: string;
  model_name: string;
  body_type: string;
  description: string;
  variants: Array<{ id?: string; name: string; specifications: Record<string, unknown> }>;
  colours: Array<{ name: string; hex: string }>;
};

export class CatalogError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'CatalogError';
  }
}

async function call<T>(name: string, args: Record<string, unknown>, schema: z.ZodType<T>) {
  const { data, error } = await createClient().rpc(name, args);
  if (error) throw new CatalogError(error.message || 'CATALOG_REQUEST_FAILED');
  return schema.parse(data);
}

export function fetchCatalogPage(input: {
  scope: CatalogScope;
  status: CatalogStatus | null;
  search: string;
  page: number;
  pageSize: number;
}) {
  return call(
    'get_vehicle_catalog_page',
    {
      target_scope: input.scope,
      target_status: input.status,
      target_search: input.search || null,
      target_page: input.page,
      target_page_size: input.pageSize,
    },
    pageSchema,
  );
}

export const fetchCatalogEntry = (id: string) =>
  call('get_vehicle_catalog_entry', { target_id: id }, catalogEntrySchema);

export const saveCatalogEntry = (id: string | null, version: number | null, draft: CatalogDraft) =>
  call(
    'save_vehicle_catalog_entry',
    { target_id: id, expected_version: version, target_entry: draft },
    catalogEntrySchema,
  );

export const submitCatalogEntry = (entry: CatalogEntry) =>
  call(
    'submit_vehicle_catalog_entry',
    { target_id: entry.id, expected_version: entry.version },
    catalogEntrySchema,
  );

export const reviewCatalogEntry = (
  entry: CatalogEntry,
  decision: 'APPROVE' | 'REQUEST_CHANGES' | 'REJECT',
  note: string,
) =>
  call(
    'review_vehicle_catalog_entry',
    {
      target_id: entry.id,
      expected_version: entry.version,
      target_decision: decision,
      target_note: note || null,
    },
    catalogEntrySchema,
  );

export const setCatalogVisibility = (entry: CatalogEntry, visibility: 'PUBLIC' | 'PRIVATE') =>
  call(
    'set_vehicle_catalog_visibility',
    { target_id: entry.id, expected_version: entry.version, target_visibility: visibility },
    catalogEntrySchema,
  );

export const deleteCatalogEntry = (entry: CatalogEntry) =>
  call(
    'delete_vehicle_catalog_entry',
    { target_id: entry.id, expected_version: entry.version },
    z.object({ id: z.uuid() }),
  );

export const addCatalogEntryToMyModels = (id: string) =>
  call(
    'add_vehicle_catalog_entry_to_my_models',
    { target_id: id },
    z.object({ model_id: z.uuid() }),
  );

export const removeCatalogImage = (imageId: string) =>
  call('remove_vehicle_catalog_image', { target_image_id: imageId }, z.object({ id: z.uuid() }));

type Envelope<T> = { ok: boolean; data: T | null; error: { code: string } | null };

async function invoke<T>(name: string, body: Record<string, unknown>) {
  const { data, error } = await createClient().functions.invoke<Envelope<T>>(name, { body });
  if (error || !data?.ok || !data.data)
    throw new CatalogError(data?.error?.code ?? 'CATALOG_PHOTO_FAILED');
  return data.data;
}

export const catalogImageMimeTypes = ['image/jpeg', 'image/png', 'image/webp'];
export const catalogImageMaxBytes = 10 * 1024 * 1024;

async function sha256Base64(buffer: ArrayBuffer) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
  let binary = '';
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Uploads one photo straight to private storage through a signed URL, then records it. */
export async function uploadCatalogImage(entryId: string, file: File) {
  if (!catalogImageMimeTypes.includes(file.type)) throw new CatalogError('CATALOG_PHOTO_TYPE');
  if (file.size < 1 || file.size > catalogImageMaxBytes)
    throw new CatalogError('CATALOG_PHOTO_TOO_LARGE');
  const presign = await invoke<{
    upload_id: string;
    upload_url: string;
    required_headers: Record<string, string>;
  }>('catalog-image-presign', {
    entry_id: entryId,
    file_name: file.name.slice(0, 200) || 'photo',
    mime_type: file.type,
    size_bytes: file.size,
    checksum_sha256: await sha256Base64(await file.arrayBuffer()),
  });
  const uploaded = await fetch(presign.upload_url, {
    method: 'PUT',
    headers: presign.required_headers,
    body: file,
  }).catch(() => null);
  if (!uploaded?.ok) throw new CatalogError('CATALOG_PHOTO_FAILED');
  await invoke('catalog-image-finalize', { upload_id: presign.upload_id });
}

/** Short-lived view links (10 minutes) for photos the caller may see. */
export async function fetchCatalogImageUrls(imageIds: string[]) {
  if (imageIds.length === 0) return {};
  const data = await invoke<{ urls: Record<string, string> }>('catalog-image-urls', {
    image_ids: imageIds.slice(0, 50),
  });
  return data.urls;
}

const messages: Record<string, string> = {
  CATALOG_ENTRY_DUPLICATE_PUBLIC:
    'A verified public listing for this brand and model already exists. Add that one to your models instead.',
  CATALOG_ENTRY_VERSION_CONFLICT:
    'Someone else changed this vehicle. Close it, reopen it and try again.',
  CATALOG_ENTRY_UNDER_REVIEW: 'This vehicle is waiting for review and cannot be edited now.',
  CATALOG_ENTRY_NEEDS_A_VARIANT: 'Add at least one variant before sending it for review.',
  COMPLETE_STANDARD_SPECIFICATIONS_OR_MARK_NOT_AVAILABLE:
    'Fill in every standard specification of each variant, or choose Not available.',
  INVALID_CATALOG_REVIEW: 'Write a note of at least 5 characters for the dealership.',
  CATALOG_PHOTO_TYPE: 'Upload a JPEG, PNG or WebP photo.',
  CATALOG_PHOTO_TOO_LARGE: 'Photos can be up to 10 MB.',
  PERMISSION_DENIED: 'You cannot change this vehicle.',
  MASTER_DATA_MANAGE_PERMISSION_REQUIRED: 'Your role cannot manage vehicle masters.',
};

export function catalogErrorMessage(error: unknown) {
  const code = error instanceof CatalogError ? error.code : '';
  return messages[code] ?? 'The vehicle catalog request failed. Try again.';
}
