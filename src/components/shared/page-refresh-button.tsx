'use client';

import { useQueryClient, type Query } from '@tanstack/react-query';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import { RefreshIcon } from '@/components/shared/refresh-icon';
import { Button } from '@/components/ui/button';

/** Manual refresh limit from AGENTS.md 11.8: 3 per minute per user per page. */
const LIMIT = 3;
const WINDOW_MS = 60_000;

/** The shell's own data (header, notifications, calling desk) is not part of the page. */
const SHELL_KEYS = new Set([
  'header-credit-balance',
  'header-notifications',
  'followup-reminders',
  'profile-avatar-url',
  'voice-me',
  'workspace',
]);

// Kept per tab across navigations, so leaving and coming back does not reset the quota.
const pressesByPage = new Map<string, number[]>();

function recentPresses(page: string, now: number) {
  const kept = (pressesByPage.get(page) ?? []).filter((at) => now - at < WINDOW_MS);
  pressesByPage.set(page, kept);
  return kept;
}

function isPageQuery(query: Query) {
  const head = query.queryKey[0];
  return !(typeof head === 'string' && SHELL_KEYS.has(head));
}

/**
 * Reloads what the current page shows: every active query except the shell's own.
 * Shown by `PageHeader` on every page, so a list, queue or report never needs its own.
 */
export function PageRefreshButton() {
  const queryClient = useQueryClient();
  const page = usePathname();
  const [refreshing, setRefreshing] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const presses = recentPresses(page, now);
  const remaining = Math.max(0, LIMIT - presses.length);

  // Re-enable the button when the oldest press leaves the one-minute window.
  useEffect(() => {
    if (remaining > 0 || !presses.length) return;
    const wait = WINDOW_MS - (Date.now() - presses[0]!) + 50;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(wait, 0));
    return () => window.clearTimeout(timer);
  }, [remaining, presses]);

  const refresh = async () => {
    const at = Date.now();
    if (recentPresses(page, at).length >= LIMIT) return;
    pressesByPage.get(page)!.push(at);
    setNow(at);
    setRefreshing(true);
    try {
      await queryClient.refetchQueries({ type: 'active', predicate: isPageQuery });
    } finally {
      setRefreshing(false);
    }
  };

  const title =
    remaining > 0
      ? `Reload this page's data · ${remaining}/${LIMIT} refreshes left this minute`
      : 'Refresh limit reached. Try again in a minute.';
  return (
    <Button
      type="button"
      variant="outline"
      onClick={() => void refresh()}
      disabled={refreshing || remaining === 0}
      title={title}
      aria-label={title}
    >
      <RefreshIcon className="size-4" spinning={refreshing} />
      Refresh
    </Button>
  );
}
