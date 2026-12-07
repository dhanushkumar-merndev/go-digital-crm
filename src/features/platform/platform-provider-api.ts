import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

const count = z.coerce.number().int().nonnegative();

export const providerStatusSchema = z.enum(['HEALTHY', 'WARNING', 'FAILED', 'DISABLED']);

const providerSchema = z.object({
  provider_key: z.string(),
  connections: count,
  tenants: count,
  failing: count,
  events_today: count,
  failures_today: count,
  failures_30d: count,
  last_error_code: z.string().nullable(),
  last_error_at: z.string().nullable(),
  new_connections_enabled: z.boolean(),
  disabled_reason: z.string().nullable(),
  status: providerStatusSchema,
});

const providerPageSchema = z.object({
  providers: z.array(providerSchema),
  kpis: z.object({
    providers: count,
    healthy: count,
    warning: count,
    failed: count,
    disabled: count,
    failures_today: count,
  }),
  events_14d: z.array(z.object({ name: z.string(), value: count, secondary: count })),
});

export type PlatformProvider = z.infer<typeof providerSchema>;
export type PlatformProviderPage = z.infer<typeof providerPageSchema>;

export async function fetchPlatformProviderPage(signal?: AbortSignal) {
  const request = createClient().rpc('get_platform_provider_page');
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return providerPageSchema.parse(data);
}

const providerErrorSchema = z.object({
  id: z.uuid(),
  received_at: z.string(),
  processed_at: z.string().nullable(),
  provider_key: z.string(),
  connection_name: z.string(),
  organization_id: z.uuid(),
  organization_name: z.string(),
  event_type: z.string(),
  safe_error_code: z.string().nullable(),
  attempt_count: count,
  status: z.string(),
});

export type ProviderErrorCursor = { received_at: string; id: string };
export type PlatformProviderError = z.infer<typeof providerErrorSchema>;

export async function fetchPlatformProviderErrors(input: {
  providerKey: string | null;
  cursor: ProviderErrorCursor | null;
  pageSize: number;
  signal?: AbortSignal;
}) {
  const request = createClient().rpc('get_platform_provider_errors', {
    target_provider_key: input.providerKey,
    target_cursor_received_at: input.cursor?.received_at ?? null,
    target_cursor_id: input.cursor?.id ?? null,
    target_page_size: input.pageSize,
  });
  const { data, error } = await (input.signal ? request.abortSignal(input.signal) : request);
  if (error) throw error;
  const rows = z.object({ rows: z.array(providerErrorSchema) }).parse(data).rows;
  const hasMore = rows.length > input.pageSize;
  const page = hasMore ? rows.slice(0, input.pageSize) : rows;
  const last = page[page.length - 1];
  return {
    rows: page,
    nextCursor: hasMore && last ? { received_at: last.received_at, id: last.id } : null,
  };
}

export async function setProviderNewConnections(input: {
  providerKey: string;
  enabled: boolean;
  reason: string;
}) {
  const { error } = await createClient().rpc('set_platform_provider_new_connections', {
    target_provider_key: input.providerKey,
    target_enabled: input.enabled,
    target_reason: input.reason,
    target_request_id: crypto.randomUUID(),
  });
  if (error) throw error;
}

export async function retryProviderEvent(input: { eventId: string; reason: string }) {
  const { error } = await createClient().rpc('retry_platform_provider_event', {
    target_event_id: input.eventId,
    target_reason: input.reason,
    target_request_id: crypto.randomUUID(),
  });
  if (error) throw error;
}

/** What each adapter is, for people. Keys not listed show their key, title-cased. */
export const providerCatalog: Record<string, { label: string; type: string }> = {
  meta: { label: 'Meta (Facebook / Instagram)', type: 'Lead source' },
  google_ads: { label: 'Google Ads', type: 'Lead source' },
  google_business_profile: { label: 'Google Business Profile', type: 'Reviews' },
  website: { label: 'Website Lead API', type: 'Lead source' },
  cardekho: { label: 'CarDekho', type: 'Lead source' },
  carwale: { label: 'CarWale', type: 'Lead source' },
  justdial: { label: 'Justdial', type: 'Lead source' },
  indiamart: { label: 'IndiaMART', type: 'Lead source' },
  whatsapp_cloud: { label: 'WhatsApp Business Platform', type: 'Messaging' },
  whatsapp_personal_baileys: { label: 'Personal WhatsApp', type: 'Messaging' },
  msg91: { label: 'MSG91', type: 'SMS' },
  brevo: { label: 'Brevo', type: 'Email' },
  voice_ai: { label: 'Voice server (AI calls)', type: 'Calling' },
  telecmi: { label: 'TeleCMI', type: 'Calling (legacy)' },
  openrouter: { label: 'OpenRouter', type: 'AI' },
  groq: { label: 'Groq', type: 'AI' },
};

export function providerLabel(key: string) {
  return (
    providerCatalog[key]?.label ??
    key.replaceAll('_', ' ').replace(/\b\w/g, (letter) => letter.toUpperCase())
  );
}
