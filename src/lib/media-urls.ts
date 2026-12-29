'use client';

import { useQuery } from '@tanstack/react-query';
import { fetchCatalogImageUrls } from '@/features/administration/vehicle-catalog-api';
import { createClient } from '@/lib/supabase/client';

const imageMimeTypes = ['image/jpeg', 'image/png', 'image/webp'] as const;
const defaultMaxBytes = 5 * 1024 * 1024;

type Envelope<T> = { ok: boolean; data: T | null; error: { code?: string } | null };

async function invokeEdge<T>(name: string, body: Record<string, unknown>, fallback: string) {
  const { data, error } = await createClient().functions.invoke<Envelope<T>>(name, { body });
  if (error || !data?.ok || !data.data) {
    throw new Error(data?.error?.code ?? fallback);
  }
  return data.data;
}

const imageErrorMessages: Record<string, string> = {
  IMAGE_TYPE_INVALID: 'Use a JPG, PNG or WebP photo.',
  IMAGE_SIZE_INVALID: 'The photo must be under 5 MB.',
  PERMISSION_DENIED: 'You cannot add photos here.',
  PLAN_STORAGE_FULL:
    'Your plan’s file storage is full. Ask Go Digital Marketing for a bigger plan.',
  ACCESS_NOT_READY: 'Your access is still loading. Try again in a moment.',
  IMAGE_UPLOAD_FAILED:
    'The photo could not be sent to storage. Check your connection and try again; if it keeps failing, tell your administrator.',
};

/** Plain words for an upload failure, never the raw code. */
export function imageUploadMessage(error: unknown) {
  const code = error instanceof Error ? error.message : '';
  return imageErrorMessages[code] ?? imageErrorMessages.IMAGE_UPLOAD_FAILED;
}

async function sha256Base64(buffer: ArrayBuffer) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
  let binary = '';
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * Uploads one photo to private object storage through `presign-upload` and
 * `object-upload-finalize`, returning the finalized `object_files.id`.
 */
export async function uploadPrivateImage(input: {
  organizationId: string;
  branchId?: string | null;
  resourceType: 'organization' | 'stock_unit' | 'booking';
  resourceId: string;
  file: File;
  maxBytes?: number;
  /** Accepted types; JPG, PNG and WebP when omitted. */
  mimeTypes?: readonly string[];
}) {
  const max = input.maxBytes ?? defaultMaxBytes;
  if (!(input.mimeTypes ?? imageMimeTypes).includes(input.file.type)) {
    throw new Error('IMAGE_TYPE_INVALID');
  }
  if (input.file.size < 1 || input.file.size > max) {
    throw new Error('IMAGE_SIZE_INVALID');
  }
  const presign = await invokeEdge<{
    upload_intent_id: string;
    upload_url: string;
    required_headers: Record<string, string>;
  }>(
    'presign-upload',
    {
      organization_id: input.organizationId,
      branch_id: input.branchId ?? null,
      resource_type: input.resourceType,
      resource_id: input.resourceId,
      file_name: input.file.name.slice(0, 200) || 'photo.jpg',
      mime_type: input.file.type,
      size_bytes: input.file.size,
      checksum_sha256: await sha256Base64(await input.file.arrayBuffer()),
    },
    'IMAGE_UPLOAD_FAILED',
  );
  const uploaded = await fetch(presign.upload_url, {
    method: 'PUT',
    headers: presign.required_headers,
    body: input.file,
  }).catch(() => null);
  if (!uploaded?.ok) {
    throw new Error('IMAGE_UPLOAD_FAILED');
  }
  const finalized = await invokeEdge<{ object_file_id: string }>(
    'object-upload-finalize',
    { upload_intent_id: presign.upload_intent_id },
    'IMAGE_UPLOAD_FAILED',
  );
  return finalized.object_file_id;
}

function uniqueSortedIds(ids: Array<string | null | undefined>, limit = 50) {
  return [...new Set(ids.filter((id): id is string => Boolean(id)))].sort().slice(0, limit);
}

/** Batch-resolves short-lived signed URLs for Global Vehicle Catalog cover images. */
export function useCatalogCoverUrls(coverImageIds: Array<string | null | undefined>) {
  const uniqueIds = uniqueSortedIds(coverImageIds, 50);
  return useQuery({
    queryKey: ['vehicle-catalog-images', uniqueIds],
    queryFn: () => fetchCatalogImageUrls(uniqueIds),
    enabled: uniqueIds.length > 0,
    staleTime: 5 * 60_000,
    gcTime: 8 * 60_000,
  });
}

/** Batch-resolves short-lived signed URLs for private `object_files` images. */
export function useObjectImageUrls(objectFileIds: Array<string | null | undefined>) {
  const uniqueIds = uniqueSortedIds(objectFileIds, 50);
  return useQuery({
    queryKey: ['object-image-urls', uniqueIds],
    queryFn: async () => {
      const entries = await Promise.allSettled(
        uniqueIds.map(async (id) => {
          const result = await invokeEdge<{ download_url: string }>(
            'presign-download',
            { object_file_id: id },
            'IMAGE_DOWNLOAD_FAILED',
          );
          return [id, result.download_url] as const;
        }),
      );
      const urls: Record<string, string> = {};
      for (const entry of entries) {
        if (entry.status === 'fulfilled') {
          urls[entry.value[0]] = entry.value[1];
        }
      }
      return urls;
    },
    enabled: uniqueIds.length > 0,
    staleTime: 3 * 60_000,
    gcTime: 5 * 60_000,
  });
}

/** Picks unit/item uploaded photo first, then catalog cover photo, then local studio fallback. */
export function resolveEntityImageUrl(input: {
  objectFileId?: string | null;
  coverImageId?: string | null;
  objectUrls?: Record<string, string>;
  coverUrls?: Record<string, string>;
  fallback: string;
}) {
  if (input.objectFileId && input.objectUrls?.[input.objectFileId]) {
    return input.objectUrls[input.objectFileId];
  }
  if (input.coverImageId && input.coverUrls?.[input.coverImageId]) {
    return input.coverUrls[input.coverImageId];
  }
  return input.fallback;
}
