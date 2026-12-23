/** Idle sign-out, shared by every open tab of one browser (Security → Sign-in rules). */
export const IDLE_WARNING_MS = 60_000;
const ACTIVITY_KEY = 'gdm-last-activity';

/** Last activity of this sign-in. One left by an earlier sign-in does not count. */
export function readLastActivity(sessionKey: string): number | null {
  try {
    const [key, at] = JSON.parse(window.localStorage.getItem(ACTIVITY_KEY) ?? '[]') as unknown[];
    return key === sessionKey && typeof at === 'number' ? at : null;
  } catch {
    return null;
  }
}

export function writeLastActivity(sessionKey: string, at = Date.now()) {
  try {
    window.localStorage.setItem(ACTIVITY_KEY, JSON.stringify([sessionKey, at]));
  } catch {
    // Storage is blocked: each tab then only knows its own activity.
  }
}

export function idleState(lastActivity: number, idleMinutes: number, now = Date.now()) {
  const left = lastActivity + idleMinutes * 60_000 - now;
  if (left <= 0) return { kind: 'expired' as const, left: 0 };
  return left <= IDLE_WARNING_MS
    ? { kind: 'warning' as const, left }
    : { kind: 'active' as const, left };
}
