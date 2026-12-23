import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

const eventSchema = z.object({
  id: z.uuid(),
  event_type: z.string(),
  status: z.enum(['FAILED', 'UNMAPPED']),
  error_code: z.string().nullable(),
  attempt_count: z.coerce.number().int().nonnegative(),
  received_at: z.string(),
  processed_at: z.string().nullable(),
  connection_id: z.uuid(),
  connection_name: z.string(),
  provider_key: z.string(),
  branches: z.array(z.string()),
});

const issuesSchema = z.object({
  can_manage: z.boolean(),
  total: z.coerce.number().int().nonnegative(),
  connections: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      provider_key: z.string(),
      failed: z.coerce.number().int().nonnegative(),
      unmatched: z.coerce.number().int().nonnegative(),
    }),
  ),
  records: z.array(eventSchema),
});

export type FailedEvent = z.infer<typeof eventSchema>;

export async function fetchFailedEvents(
  input: { page: number; pageSize: number; connectionId: string | null },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_tenant_provider_event_issues', {
    target_page: input.page,
    target_page_size: input.pageSize,
    target_connection_id: input.connectionId,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return issuesSchema.parse(data);
}

/** One event, or everything failed and unmatched on one connection. */
export async function retryFailedEvents(
  target:
    { eventId: string; connectionId?: undefined } | { connectionId: string; eventId?: undefined },
) {
  const { data, error } = await createClient().rpc('retry_tenant_provider_events', {
    target_event_id: target.eventId ?? null,
    target_connection_id: target.connectionId ?? null,
    target_request_id: crypto.randomUUID(),
  });
  if (error) throw error;
  return z.object({ retried: z.coerce.number().int() }).parse(data);
}

export async function ignoreFailedEvent(eventId: string, reason: string) {
  const { error } = await createClient().rpc('ignore_tenant_provider_event', {
    target_event_id: eventId,
    target_reason: reason,
    target_request_id: crypto.randomUUID(),
  });
  if (error) throw error;
}

const eventNames: Record<string, string> = {
  META_LEADGEN: 'Meta lead',
  GOOGLE_LEAD_FORM: 'Google lead form',
  WHATSAPP_INBOUND_MESSAGE: 'WhatsApp message received',
  WHATSAPP_MESSAGE_STATUS: 'WhatsApp delivery status',
  META_MESSENGER_INBOUND: 'Messenger message received',
  META_MESSENGER_STATUS: 'Messenger delivery status',
  META_INSTAGRAM_INBOUND: 'Instagram message received',
  META_INSTAGRAM_STATUS: 'Instagram delivery status',
  TELECMI_CALL_EVENT: 'Call record',
};

export function failedEventName(eventType: string) {
  return eventNames[eventType] ?? sentence(eventType);
}

/** What went wrong and what to do about it, never the provider's own text. */
export function failedEventReason(code: string | null) {
  if (!code) return 'No reason was recorded. Retry it once.';
  if (code.includes('RECONNECT_REQUIRED') || code.startsWith('INTEGRATION_CREDENTIAL'))
    return 'The connection needs to be signed in again. Reconnect it, then retry.';
  if (code === 'CONNECTED_ACCOUNT_NOT_ACTIVE')
    return 'The connection was switched off. Switch it on, then retry.';
  if (code.endsWith('NOT_MAPPED'))
    return 'No branch or team is set for this page, form, campaign or number. Map it in Integrations, then retry.';
  if (code.endsWith('MINIMUM_FIELDS_MISSING') || code === 'INVALID_PROVIDER_LEAD_IDENTITY')
    return 'The lead came without a usable name or phone number. Check the form fields and mapping.';
  if (code === 'PROVIDER_LEAD_REJECTED')
    return 'The lead details were not accepted. Check the field mapping, then retry.';
  if (code === 'PROVIDER_EVENT_RETRY_EXHAUSTED' || code.endsWith('TEMPORARILY_UNAVAILABLE'))
    return 'The provider did not answer after several tries. Retry it now.';
  if (code === 'WHATSAPP_OUTBOUND_MESSAGE_NOT_FOUND')
    return 'A delivery update for a message that was not sent from this CRM. Safe to ignore.';
  if (code === 'TELECMI_NOT_USED') return 'Calls no longer use TeleCMI. Safe to ignore.';
  if (code === 'INTEGRATION_ENCRYPTION_KEY_MISSING' || code === 'META_GRAPH_API_VERSION_INVALID')
    return 'A platform setting was missing. Retry it; if it fails again, contact support.';
  return `${sentence(code)}.`;
}

function sentence(value: string) {
  const text = value.replaceAll('_', ' ').toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
}
