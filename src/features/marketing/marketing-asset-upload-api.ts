import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

type Envelope<T> = { ok: boolean; data: T | null; error: { code: string } | null };

export const marketingAssetMimeTypes = ['image/jpeg', 'image/png', 'image/webp', 'video/mp4'];
/** Match the server caps for resource type marketing_asset. */
export function marketingAssetMaxBytes(mime: string) {
  return mime === 'video/mp4' ? 250 * 1024 * 1024 : 20 * 1024 * 1024;
}

export class MarketingAssetUploadError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'MarketingAssetUploadError';
  }
}

async function invoke<T>(name: string, body: Record<string, unknown>) {
  const { data, error } = await createClient().functions.invoke<Envelope<T>>(name, { body });
  if (error || !data?.ok || !data.data)
    throw new MarketingAssetUploadError(data?.error?.code ?? 'ASSET_UPLOAD_FAILED');
  return data.data;
}

async function sha256Base64(buffer: ArrayBuffer) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
  let binary = '';
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Sends one file straight to private object storage through a signed URL; returns its id. */
export async function storeMarketingFile(
  file: File,
  resourceType: 'marketing_asset' | 'marketing_brand',
) {
  const client = createClient();
  const context = await client.rpc('get_access_context');
  const organizationId = (context.data as { organization_id?: string } | null)?.organization_id;
  if (context.error || !organizationId) throw new MarketingAssetUploadError('ASSET_UPLOAD_FAILED');
  const presign = await invoke<{
    upload_intent_id: string;
    upload_url: string;
    required_headers: Record<string, string>;
  }>('presign-upload', {
    organization_id: organizationId,
    branch_id: null,
    resource_type: resourceType,
    resource_id: organizationId,
    file_name: file.name,
    mime_type: file.type,
    size_bytes: file.size,
    checksum_sha256: await sha256Base64(await file.arrayBuffer()),
  });
  const uploaded = await fetch(presign.upload_url, {
    method: 'PUT',
    headers: presign.required_headers,
    body: file,
  }).catch(() => null);
  // No response at all: storage refused the browser (network or storage settings), not the user.
  if (!uploaded) throw new MarketingAssetUploadError('ASSET_STORAGE_UNREACHABLE');
  if (!uploaded.ok) throw new MarketingAssetUploadError('ASSET_UPLOAD_FAILED');
  const finalized = await invoke<{ object_file_id: string }>('object-upload-finalize', {
    upload_intent_id: presign.upload_intent_id,
  });
  return z.uuid().parse(finalized.object_file_id);
}

/**
 * Stores an image or MP4, then files it in the asset library (add_marketing_asset_upload),
 * where social posts can use it.
 */
export async function uploadMarketingAsset(file: File) {
  if (!marketingAssetMimeTypes.includes(file.type) || file.size < 1)
    throw new MarketingAssetUploadError('ASSET_FILE_TYPE');
  if (file.size > marketingAssetMaxBytes(file.type))
    throw new MarketingAssetUploadError('ASSET_FILE_TOO_LARGE');
  const objectFileId = await storeMarketingFile(file, 'marketing_asset');
  const name =
    file.name
      .replace(/\.[^.]+$/, '')
      .trim()
      .slice(0, 180) || 'Uploaded asset';
  const { data, error } = await createClient().rpc('add_marketing_asset_upload', {
    target_object_file_id: objectFileId,
    target_name: name.length >= 2 ? name : `${name} asset`,
  });
  if (error) throw new MarketingAssetUploadError('ASSET_UPLOAD_FAILED');
  return z.object({ id: z.uuid() }).parse(data);
}

/**
 * A short-lived link to one library picture or video. Uploads are ordinary object files
 * (presign-download); a picture saved from AI Studio may only be readable as an AI output,
 * so that is the fallback.
 */
export async function getMarketingAssetUrl(objectFileId: string) {
  try {
    return await invoke<{ download_url: string }>('presign-download', {
      object_file_id: objectFileId,
    });
  } catch {
    return invoke<{ download_url: string }>('ai-image-download', { object_file_id: objectFileId });
  }
}

export function marketingAssetUploadMessage(error: unknown) {
  const code = error instanceof MarketingAssetUploadError ? error.code : '';
  if (code === 'ASSET_FILE_TYPE') return 'Upload a JPEG, PNG or WebP image, or an MP4 video.';
  if (code === 'ASSET_FILE_TOO_LARGE') return 'Images can be up to 20 MB and videos up to 250 MB.';
  if (code === 'ASSET_STORAGE_UNREACHABLE')
    return 'The file could not reach file storage. Check your connection and try again; if it keeps failing, tell your admin.';
  return 'The file could not be uploaded. Try again; if it keeps failing, tell your admin.';
}
