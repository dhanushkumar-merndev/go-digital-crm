import { createClient } from '@/lib/supabase/client';

type Envelope<T> = {
  ok: boolean;
  data: T | null;
  error: { code: string; message: string; details?: unknown } | null;
};

/** Stable error code from a failed platform action (the server's code, else a fallback). */
export class PlatformActionError extends Error {
  constructor(
    readonly code: string,
    message?: string,
    readonly details?: unknown,
  ) {
    super(message ?? code);
  }
}

/**
 * Calls a crm-api `/functions/v1` handler and unwraps the `{ok,data,error}` envelope. A
 * failure throws `PlatformActionError` carrying the server's stable code, whether the
 * server answered with an error status (the client reports that as `error.context`) or
 * with `ok: false`.
 */
export async function invokePlatformFunction<T>(
  name: string,
  body: Record<string, unknown>,
  fallbackCode = 'PLATFORM_ACTION_FAILED',
): Promise<T> {
  const { data, error } = await createClient().functions.invoke<Envelope<T>>(name, { body });
  if (error) {
    const context = (error as { context?: unknown }).context;
    if (context instanceof Response) {
      const envelope = (await context
        .clone()
        .json()
        .catch(() => null)) as Envelope<T> | null;
      if (envelope?.error?.code)
        throw new PlatformActionError(
          envelope.error.code,
          envelope.error.message,
          envelope.error.details,
        );
    }
    throw new PlatformActionError(fallbackCode);
  }
  if (!data?.ok || data.data === null)
    throw new PlatformActionError(
      data?.error?.code ?? fallbackCode,
      data?.error?.message,
      data?.error?.details,
    );
  return data.data;
}
