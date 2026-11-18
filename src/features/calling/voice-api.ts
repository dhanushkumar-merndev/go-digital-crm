'use client';

import { createClient } from '@/lib/supabase/client';

/**
 * Browser client for the voice server, reached through crm-api's `voice` function as the
 * signed-in CRM person (`/functions/v1/voice/<path>` -> voice server `/v1/<path>`). The
 * voice server answers `{ error: { code, message } }` on failure; the bridge itself
 * answers the CRM envelope `{ ok: false, error: { code, message } }`. Both are read here.
 */
export class VoiceApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
  ) {
    super(message);
  }
}

async function token() {
  const { data } = await createClient().auth.getSession();
  const accessToken = data.session?.access_token;
  if (!accessToken) throw new VoiceApiError(401, 'Sign in again to continue.', 'UNAUTHORIZED');
  return accessToken;
}

function voiceUrl(path: string) {
  const base = (process.env.NEXT_PUBLIC_SUPABASE_URL ?? '').replace(/\/$/, '');
  return `${base}/functions/v1/voice/${path.replace(/^\//, '')}`;
}

async function parse<T>(response: Response): Promise<T> {
  if (response.status === 204) return undefined as T;
  const body = (await response.json().catch(() => null)) as {
    error?: { code?: string; message?: string };
  } | null;
  if (!response.ok) {
    throw new VoiceApiError(
      response.status,
      body?.error?.message ?? `The calling server answered ${response.status}.`,
      body?.error?.code,
    );
  }
  return body as T;
}

async function request<T>(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${await token()}`,
    apikey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '',
  };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (method === 'POST') headers['idempotency-key'] = crypto.randomUUID();
  let response: Response;
  try {
    response = await fetch(voiceUrl(path), {
      method,
      headers,
      cache: 'no-store',
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(30_000),
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
    throw new VoiceApiError(0, 'The calling server could not be reached. Try again.');
  }
  return parse<T>(response);
}

export const voiceGet = <T>(path: string, signal?: AbortSignal) =>
  request<T>('GET', path, undefined, signal);

export const voiceSend = <T>(method: 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown) =>
  request<T>(method, path, body);

export function voiceErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong.';
}
