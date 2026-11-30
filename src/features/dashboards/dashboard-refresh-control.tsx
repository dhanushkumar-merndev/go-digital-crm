import type { ReactNode } from 'react';
import { RefreshIcon } from '@/components/shared/refresh-icon';
import { headerChipShape } from '@/components/shared/header-chip';
import { Button } from '@/components/ui/button';

/**
 * Compact sync timestamp + manual-refresh quota pill for dashboard page headers.
 * Keeps the header single-row on mobile and tablet without verbose status copy.
 */
export function DashboardRefreshControl({
  label,
  syncedTitle,
  onRefresh,
  refreshing,
  disabled,
  manualRefreshRemaining,
  stale = false,
  message,
}: {
  label: ReactNode;
  syncedTitle: string;
  onRefresh: () => void;
  refreshing: boolean;
  disabled: boolean;
  manualRefreshRemaining: number;
  stale?: boolean;
  message?: string;
}) {
  const quotaText = `${manualRefreshRemaining}/3 manual refreshes left`;
  return (
    <div className="flex flex-col items-end gap-1">
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={onRefresh}
        disabled={disabled}
        title={`${syncedTitle} · ${quotaText}`}
        className={`${headerChipShape} gap-1.5 bg-white text-heading-soft shadow-none hover:bg-slate-50`}
      >
        <RefreshIcon className="size-3.5 shrink-0 text-muted-foreground" spinning={refreshing} />
        {label}
        <span
          aria-hidden
          className="border-l border-border pl-1.5 text-[11px] font-medium tabular-nums text-muted-foreground"
        >
          {manualRefreshRemaining}/3
        </span>
        <span className="sr-only"> · {quotaText}</span>
      </Button>
      {stale ? <span className="text-[11px] text-muted-foreground">Updating&hellip;</span> : null}
      {message ? (
        <span className="max-w-52 text-right text-[11px] text-rose-600">{message}</span>
      ) : null}
    </div>
  );
}
