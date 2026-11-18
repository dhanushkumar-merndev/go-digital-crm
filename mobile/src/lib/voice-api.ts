import * as Crypto from 'expo-crypto';
import { mobileSupabaseConfiguration } from './runtime-config';
import { supabase } from './supabase';

/**
 * Built-in calling (the voice server inside Go Digital), turned on per build with
 * EXPO_PUBLIC_VOICE_CALLING=on, like NEXT_PUBLIC_VOICE_CALLING on web. Off, the app dials
 * from the phone exactly as before.
 */
export const voiceCallingEnabled = process.env.EXPO_PUBLIC_VOICE_CALLING?.trim() === 'on';

export class VoiceApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
  ) {
    super(message);
  }
}

/**
 * The voice server through crm-api's `voice` bridge, as the signed-in person:
 * `/functions/v1/voice/<path>` -> voice server `/v1/<path>`. Same client as web.
 */
async function request<T>(
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  body?: unknown,
): Promise<T> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new VoiceApiError(401, 'Sign in again to continue.', 'UNAUTHORIZED');
  const base = mobileSupabaseConfiguration.url.replace(/\/$/, '');
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    apikey: mobileSupabaseConfiguration.anonKey,
  };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (method === 'POST') headers['idempotency-key'] = Crypto.randomUUID();
  let response: Response;
  try {
    response = await fetch(`${base}/functions/v1/voice/${path.replace(/^\//, '')}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new VoiceApiError(0, 'The calling server could not be reached. Try again.');
  }
  if (response.status === 204) return undefined as T;
  const parsed = (await response.json().catch(() => null)) as {
    error?: { code?: string; message?: string };
  } | null;
  if (!response.ok) {
    throw new VoiceApiError(
      response.status,
      parsed?.error?.message ?? `The calling server answered ${response.status}.`,
      parsed?.error?.code,
    );
  }
  return parsed as T;
}

export const voiceGet = <T>(path: string) => request<T>('GET', path);
export const voiceSend = <T>(method: 'POST' | 'PUT', path: string, body?: unknown) =>
  request<T>(method, path, body);

export function voiceErrorMessage(error: unknown) {
  if (error instanceof VoiceApiError) return error.message;
  return 'Something went wrong with calling. Try again.';
}

/** A customer number as E.164 for the voice server; ten digits are an Indian mobile. */
export function toE164(phone: string | null | undefined) {
  const raw = (phone ?? '').trim();
  const digits = raw.replace(/\D/g, '');
  if (raw.startsWith('+') && digits.length >= 8 && digits.length <= 15) return `+${digits}`;
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  return null;
}

export type VoiceMe = {
  user: { id: string; phone: string | null } | null;
  org: { status: string; features: { staff_calling?: boolean } };
};

export type DeskOffer = {
  offer_id: string;
  call_id: string;
  caller: string;
  business_number: string;
  label: string | null;
  team: string;
  expires_ms: number;
  secs: number;
};

export type DeskCallState = {
  call_id: string;
  state: 'ringing_you' | 'dialing_customer' | 'connected' | 'missed' | 'ended';
  caller?: string;
  to?: string;
  reason?: string;
};
