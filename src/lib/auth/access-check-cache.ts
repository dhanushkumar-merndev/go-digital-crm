// A few seconds' memory of the access check (get_workspace_bootstrap) for one login token,
// used by src/proxy.ts.
//
// The proxy runs the check on every request it sees, and a page view brings dozens: the page
// itself plus a prefetch for each link in view (lead rows, customer links, dashboard tiles,
// the sidebar). Without this each one is a database call, and a burst of them used up the
// user's per-second allowance at crm-api, so the page landed on "Access check is temporarily
// unavailable".
//
// Safety: the key is one exact token (user, session and issue time), so a user can only ever
// get back their own answer, and a refreshed token starts fresh. A change of access (account
// locked, role removed) reaches page shells within ACCESS_CHECK_TTL_MS; every data call is
// still checked by the database on its own.

export const ACCESS_CHECK_TTL_MS = 5_000;
const MAX_ENTRIES = 5_000;

type Entry = { value: unknown; expiresAt: number };

const entries = new Map<string, Entry>();

type TokenClaims = { sub?: unknown; session_id?: unknown; iat?: unknown };

/** The cache key for one token, or null when the claims cannot identify it exactly. */
export function accessCheckKey(claims: TokenClaims | null | undefined) {
  if (!claims) return null;
  const { sub, session_id: sessionId, iat } = claims;
  if (typeof sub !== 'string' || !sub) return null;
  if (typeof sessionId !== 'string' || !sessionId) return null;
  if (typeof iat !== 'number' || !Number.isFinite(iat)) return null;
  return `${sub}|${sessionId}|${iat}`;
}

export function readAccessCheck(key: string | null, now = Date.now()): unknown {
  if (!key) return undefined;
  const entry = entries.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    entries.delete(key);
    return undefined;
  }
  return entry.value;
}

export function rememberAccessCheck(key: string | null, value: unknown, now = Date.now()) {
  if (!key) return;
  if (entries.size >= MAX_ENTRIES) {
    for (const [stored, entry] of entries) {
      if (entry.expiresAt <= now) entries.delete(stored);
    }
    // Still full of live entries: drop the oldest (Map keeps insertion order).
    while (entries.size >= MAX_ENTRIES) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  }
  entries.delete(key);
  entries.set(key, { value, expiresAt: now + ACCESS_CHECK_TTL_MS });
}

/** Sign-out and similar: forget this token's answer at once. */
export function forgetAccessCheck(key: string | null) {
  if (key) entries.delete(key);
}

export function accessCheckCacheSize() {
  return entries.size;
}
