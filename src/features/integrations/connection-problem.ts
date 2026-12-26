/** Why a connection needs attention, in plain words. The raw code stays available as a tooltip. */
export function connectionProblem(code: string | null | undefined): string | null {
  if (!code) return null;
  if (code === 'TOKEN_EXPIRING') return 'Login expires soon';
  if (code === 'OAUTH_CALLBACK_FAILED') return 'Sign-in was not finished';
  if (code.includes('DECRYPT')) return 'Saved login cannot be read';
  if (code.includes('CREDENTIAL_MISSING')) return 'No login saved';
  if (code.includes('UNREACHABLE') || code.includes('TIMEOUT')) return 'Could not be reached';
  if (code.includes('RATE_LIMITED')) return 'Too many requests, will retry';
  if (code.includes('PERMISSION') || code.includes('DENIED')) return 'Access refused';
  if (code.includes('AUTH') || code.includes('TOKEN') || code.includes('CREDENTIAL'))
    return 'Login refused, reconnect';
  if (code.includes('MAPPING') || code.includes('FIELD')) return 'A field did not match';
  if (code.includes('SYNC')) return 'Last sync failed';
  return 'Last check failed';
}
