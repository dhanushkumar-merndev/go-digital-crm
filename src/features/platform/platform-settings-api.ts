import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

const settingSchema = z.object({
  value: z.unknown(),
  updated_at: z.string(),
  updated_by: z.string().nullable(),
});
const documentTypeSchema = z.object({
  key: z.string(),
  label: z.string(),
  description: z.string().nullable(),
  required: z.boolean(),
  active: z.boolean(),
  sort_order: z.coerce.number(),
});
const seatDefaultSchema = z.object({
  role_key: z.string(),
  role_group: z.string(),
  limit_scope: z.string(),
  max_users: z.coerce.number().nullable(),
  role_name: z.string(),
});
const settingsSchema = z.object({
  settings: z.record(z.string(), settingSchema),
  document_types: z.array(documentTypeSchema),
  seat_defaults: z.array(seatDefaultSchema),
});
export type PlatformSettings = z.infer<typeof settingsSchema>;
export type OnboardingDocumentType = z.infer<typeof documentTypeSchema>;
export type SeatDefault = z.infer<typeof seatDefaultSchema>;

export async function fetchPlatformSettings(signal?: AbortSignal) {
  const request = createClient().rpc('get_platform_settings');
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return settingsSchema.parse(data);
}

export async function setPlatformSetting(key: string, value: unknown) {
  const { error } = await createClient().rpc('set_platform_setting', {
    target_key: key,
    target_value: value,
    target_request_id: crypto.randomUUID(),
  });
  if (error) throw error;
}

export async function saveOnboardingDocumentType(input: OnboardingDocumentType) {
  const { error } = await createClient().rpc('save_platform_onboarding_document_type', {
    target_key: input.key,
    target_label: input.label.trim(),
    target_description: input.description?.trim() || null,
    target_required: input.required,
    target_active: input.active,
    target_sort_order: input.sort_order,
  });
  if (error) throw error;
}

export async function saveSeatDefault(roleKey: string, maxUsers: number | null) {
  const { error } = await createClient().rpc('save_platform_role_seat_default', {
    target_role_key: roleKey,
    target_max_users: maxUsers,
    target_request_id: crypto.randomUUID(),
  });
  if (error) throw error;
}
