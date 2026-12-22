import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { readRpc } from '@/lib/supabase/read-rpc';
import { MarketingAssetUploadError, storeMarketingFile } from './marketing-asset-upload-api';

// The AI image brand kit (owner decision 2026-12-22): one per dealership, the Digital Marketing
// Manager's. The server refuses everyone else.

export const logoPositions = ['TOP_LEFT', 'TOP_RIGHT', 'BOTTOM_LEFT', 'BOTTOM_RIGHT'] as const;
export const logoSizes = ['SMALL', 'MEDIUM', 'LARGE'] as const;

const kitSchema = z.object({
  logo_object_file_id: z.uuid().nullable(),
  logo_on_dark_object_file_id: z.uuid().nullable(),
  logo_position: z.enum(logoPositions),
  logo_size: z.enum(logoSizes),
  footer_enabled: z.boolean(),
  footer_name: z.string(),
  footer_phone: z.string(),
  footer_address: z.string(),
  footer_color: z.string(),
  version: z.coerce.number(),
});
const summarySchema = z.object({
  colors: z.array(z.object({ name: z.string(), hex: z.string() })).default([]),
  fonts: z.array(z.string()).default([]),
  tone: z.string().default(''),
  logo_rules: z.string().default(''),
  do: z.array(z.string()).default([]),
  avoid: z.array(z.string()).default([]),
});
const words = { system_prompt: z.string(), poster_guide: z.string(), image_policy: z.string() };
const brandKitSchema = z.object({
  kit: kitSchema,
  reading_credits: z.coerce.number(),
  can_read: z.boolean(),
  guidance: z.object(words),
  guide: z
    .object({
      id: z.uuid(),
      status: z.enum(['QUEUED', 'RUNNING', 'READY', 'USED', 'DISMISSED', 'ERROR']),
      file_name: z.string().nullable(),
      samples: z.coerce.number(),
      safe_error_code: z.string().nullable(),
      ...words,
      summary: summarySchema,
      created_at: z.string(),
      completed_at: z.string().nullable(),
    })
    .nullable(),
  versions: z.array(
    z.object({
      id: z.uuid(),
      source: z.enum(['MANUAL', 'BRAND_GUIDE', 'RESTORED']),
      ...words,
      created_at: z.string(),
      created_by: z.string().nullable(),
    }),
  ),
});

export type BrandKitData = z.infer<typeof brandKitSchema>;
export type BrandGuide = NonNullable<BrandKitData['guide']>;
export type BrandKitForm = Omit<z.infer<typeof kitSchema>, 'version'>;

export const brandKitKey = ['marketing-desk', 'brand-kit'] as const;

export async function fetchBrandKit(signal?: AbortSignal) {
  return brandKitSchema.parse(await readRpc(createClient().rpc('get_ai_brand_kit'), signal));
}

async function run(name: string, args: Record<string, unknown>) {
  const { data, error } = await createClient().rpc(name, args);
  if (error) throw error;
  return data as unknown;
}

export function saveBrandKit(input: { kit: BrandKitForm; version: number }) {
  return run('save_ai_brand_kit', { target_kit: input.kit, target_version: input.version });
}

const imageTypes = ['image/png', 'image/jpeg', 'image/webp'];
const MB = 1024 * 1024;

/** Stores a logo or sample poster (PNG, JPEG or WebP up to 10 MB). */
export function uploadBrandImage(file: File) {
  if (!imageTypes.includes(file.type) || file.size < 1)
    throw new MarketingAssetUploadError('BRAND_IMAGE_TYPE');
  if (file.size > 10 * MB) throw new MarketingAssetUploadError('BRAND_IMAGE_TOO_LARGE');
  return storeMarketingFile(file, 'marketing_brand');
}

/** Stores the guideline and samples, then asks for the reading (Credits are held by the worker). */
export async function readBrandGuide(input: { pdf: File; samples: File[]; requestId: string }) {
  if (input.pdf.type !== 'application/pdf')
    throw new MarketingAssetUploadError('BRAND_GUIDE_FILE_NOT_FOUND');
  if (input.pdf.size > 20 * MB) throw new MarketingAssetUploadError('BRAND_PDF_TOO_LARGE');
  const samples = await Promise.all(input.samples.map((file) => uploadBrandImage(file)));
  const pdf = await storeMarketingFile(input.pdf, 'marketing_brand');
  return run('request_ai_brand_guide_reading', {
    target_pdf_file_id: pdf,
    target_sample_file_ids: samples,
    target_request_id: input.requestId,
  });
}

export function applyBrandGuide(input: {
  id: string;
  system_prompt: string;
  poster_guide: string;
  image_policy: string;
}) {
  return run('use_ai_brand_guide', {
    target_guide_id: input.id,
    target_system_prompt: input.system_prompt,
    target_poster_guide: input.poster_guide,
    target_image_policy: input.image_policy,
  });
}

export function dismissBrandGuide(id: string) {
  return run('dismiss_ai_brand_guide', { target_guide_id: id });
}

export function restoreGuidance(versionId: string) {
  return run('restore_ai_image_prompt_version', { target_version_id: versionId });
}
