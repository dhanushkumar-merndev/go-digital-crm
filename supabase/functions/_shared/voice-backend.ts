// Adapter for our own voice server, which runs AI agent calls (Plivo for the
// line, Sarvam for speech and language). Its URL and API key are platform Edge
// secrets, so no tenant credential is involved and nothing here reaches a browser.

export class VoiceBackendError extends Error {
  constructor(
    readonly code: string,
    readonly pauseDialer: boolean,
  ) {
    super(code);
    this.name = 'VoiceBackendError';
  }
}

export type VoiceBackendConfig = { url: string; apiKey: string };

export type VoiceCallBrief = {
  lead_name: string;
  system_prompt: string;
  language: 'auto';
  initial_language: string;
  extract_fields: VoiceField[];
};

export type VoiceField = {
  key: string;
  label: string;
  description: string;
  type: 'text' | 'number' | 'boolean' | 'choice';
  options?: string[];
};

const REQUEST_TIMEOUT_MS = 15_000;

export function voiceBackendConfig(): VoiceBackendConfig | null {
  const url = Deno.env.get('VOICE_BACKEND_URL')?.trim().replace(/\/$/, '');
  const apiKey = Deno.env.get('VOICE_BACKEND_API_KEY')?.trim();
  return url && apiKey ? { url, apiKey } : null;
}

/** E.164, which the voice server requires. A 10-digit Indian mobile gets +91. */
export function voiceNumber(value: string) {
  let digits = value.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  if (digits.length === 10) digits = `91${digits}`;
  if (!/^[1-9][0-9]{7,14}$/.test(digits))
    throw new VoiceBackendError('VOICE_AI_NUMBER_INVALID', false);
  return `+${digits}`;
}

/** Why a rejected call failed, and whether more calls would fail the same way. */
function failureFor(status: number, code: string | undefined) {
  if (status === 401 || status === 403) return new VoiceBackendError('VOICE_AI_AUTH_FAILED', true);
  if (code === 'provider_not_configured')
    return new VoiceBackendError('VOICE_AI_NOT_CONFIGURED', true);
  if (code === 'outside_call_hours') return new VoiceBackendError('VOICE_AI_OUTSIDE_HOURS', false);
  if (status === 429) return new VoiceBackendError('VOICE_AI_RATE_LIMITED', false);
  if (status >= 400 && status < 500) return new VoiceBackendError('VOICE_AI_REJECTED', false);
  return new VoiceBackendError('VOICE_AI_UNAVAILABLE', false);
}

/**
 * Places one call and returns the voice server's call id. The job id is the
 * idempotency key, so a retried dispatch cannot ring the customer twice.
 */
export async function startVoiceAiCall(
  config: VoiceBackendConfig,
  input: {
    jobId: string;
    callId: string;
    contextToken: string;
    toNumber: string;
    callerId: string | null;
    ringTimeoutSec: number;
    maxDurationSec: number;
    brief: VoiceCallBrief;
  },
  fetcher: typeof fetch = fetch,
): Promise<string> {
  let response: Response;
  try {
    response = await fetcher(`${config.url}/v1/calls`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': config.apiKey,
        'idempotency-key': input.jobId,
      },
      body: JSON.stringify({
        ...input.brief,
        to: voiceNumber(input.toNumber),
        ...(input.callerId ? { from: input.callerId } : {}),
        ring_timeout_secs: input.ringTimeoutSec,
        max_duration_secs: input.maxDurationSec,
        crm: { call_id: input.callId, context_token: input.contextToken },
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof VoiceBackendError) throw error;
    throw new VoiceBackendError('VOICE_AI_UNREACHABLE', false);
  }
  const body = (await response.json().catch(() => null)) as {
    call_id?: unknown;
    error?: { code?: string };
  } | null;
  if (!response.ok) throw failureFor(response.status, body?.error?.code);
  if (typeof body?.call_id !== 'string' || !body.call_id)
    throw new VoiceBackendError('VOICE_AI_RESPONSE_MALFORMED', false);
  return body.call_id;
}

/** Used by Test Connection: proves the URL and key without placing a call. */
export async function testVoiceBackend(
  config: VoiceBackendConfig,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const response = await fetcher(`${config.url}/v1/ping`, {
    headers: { 'x-api-key': config.apiKey },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw failureFor(response.status, undefined);
}
