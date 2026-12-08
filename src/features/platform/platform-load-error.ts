/**
 * What a Super Admin page shows when its data cannot load (AGENTS.md §33): the real reason in
 * plain words and a reference to quote to support. Pages used to say "MFA required" for every
 * failure, which hid a broken database function behind a session message.
 */
export function platformLoadError(error: unknown, failedAt: number) {
  const candidate = error as { code?: unknown; message?: unknown; name?: unknown } | null;
  const code = typeof candidate?.code === 'string' ? candidate.code : undefined;
  const message = typeof candidate?.message === 'string' ? candidate.message : '';
  const key = [code, message].find(
    (value): value is string => typeof value === 'string' && value.length > 0,
  );

  let description: string;
  if (
    message.includes('PLATFORM_ADMIN_REQUIRED') ||
    message.includes('MFA_REQUIRED') ||
    message.includes('PLATFORM_') ||
    code === '42501' ||
    code === 'UNAUTHENTICATED'
  ) {
    description =
      'Your session needs a Super Admin sign-in with a verified authenticator code. Sign in again, then retry.';
  } else if (candidate?.name === 'TypeError' || /fetch|network/i.test(message)) {
    description = 'The server could not be reached. Check your connection, then retry.';
  } else if (code === 'PGRST202') {
    description =
      'The server has not caught up with a database change yet. Retry in a few seconds.';
  } else {
    description =
      'The platform service returned an error. Retry; if it keeps failing, share the reference with the engineering team.';
  }

  // A stable code plus when it failed: enough to find the request in the logs.
  const stable = (code ?? (/^[A-Z0-9_]{4,}$/.test(message) ? message : 'ERROR')).slice(0, 40);
  return { description, reference: `${stable}-${failedAt.toString(36).toUpperCase()}`, raw: key };
}
