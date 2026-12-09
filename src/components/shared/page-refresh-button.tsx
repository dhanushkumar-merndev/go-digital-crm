'use client';

import { useIsFetching, useQueryClient, type Query } from '@tanstack/react-query';
import { usePathname } from 'next/navigation';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { headerChipShape } from '@/components/shared/header-chip';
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

const subscribeNothing = () => () => {};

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

  // Last sync = the newest data any of this page's queries holds; re-read whenever fetching changes.
  // Subscribing re-renders the chip when any page query fetches, so the time stays current.
  useIsFetching({ predicate: isPageQuery });
  const syncedAt = queryClient
    .getQueryCache()
    .findAll({ type: 'active', predicate: isPageQuery })
    .reduce((latest, query) => Math.max(latest, query.state.dataUpdatedAt), 0);
  // The server has no browser clock or cache, so the time is shown only once mounted.
  const mounted = useSyncExternalStore(
    subscribeNothing,
    () => true,
    () => false,
  );
  const syncedLabel =
    mounted && syncedAt
      ? new Date(syncedAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })
      : '—';

  const title =
    remaining > 0
      ? `Last synced ${syncedLabel} · reload this page's data · ${remaining}/${LIMIT} refreshes left this minute`
      : `Last synced ${syncedLabel} · refresh limit reached, try again in a minute`;
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={() => void refresh()}
      disabled={refreshing || remaining === 0}
      title={title}
      aria-label={title}
      className={`${headerChipShape} gap-1.5 bg-white text-heading-soft shadow-none hover:bg-slate-50`}
    >
      <RefreshIcon className="size-3.5 shrink-0 text-muted-foreground" spinning={refreshing} />
      <span className="tabular-nums">{syncedLabel}</span>
      <span
        aria-hidden
        className="border-l border-border pl-1.5 text-[11px] font-medium tabular-nums text-muted-foreground"
      >
        {remaining}/{LIMIT}
      </span>
    </Button>
  );
}
