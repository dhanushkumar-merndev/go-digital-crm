import { Plus } from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { Badge } from '@/components/ui/badge';
import { PageRefreshButton } from '@/components/shared/page-refresh-button';
import { Button } from '@/components/ui/button';
import type { PageSpec } from '@/lib/domain';
import { cn } from '@/lib/utils';

/**
 * The one page title. Every role's pages open the same way: the title the sidebar
 * shows, one line of context, and the page's actions on the right. No breadcrumb
 * trail (product decision 2026-11-28): the sidebar already shows where you are. Pages used to
 * hand-roll this in seven styles with the action button pushed down by
 * `sm:mt-7` beside it; the `actions` slot is where those buttons go now.
 *
 * It carries no outer margin: `PageShell` spaces it like every other section.
 */
export function PageHeader({
  spec,
  title,
  description,
  meta,
  actions,
  actionsPlacement = 'bottom',
  className,
  primaryActionHref,
  onPrimaryAction,
  refresh = true,
}: {
  spec?: PageSpec;
  /** Overrides the sidebar title. Keep it equal to the sidebar label. */
  title?: string;
  description?: ReactNode;
  /** Badges or status shown beside the title. */
  meta?: ReactNode;
  /** Buttons, pickers or menus for the right side. */
  actions?: ReactNode;
  /** 'top' keeps compact actions pinned at the top-right on mobile and tablet instead of stacking below. */
  actionsPlacement?: 'bottom' | 'top';
  className?: string;
  primaryActionHref?: string;
  onPrimaryAction?: () => void;
  /**
   * Every page gets the same Refresh button (product decision 2026-11-28). Turn it off only
   * where the page has its own quota-aware refresh control, like the dashboards.
   */
  refresh?: boolean;
}) {
  const heading = title ?? spec?.title ?? '';
  const context = description ?? spec?.description;
  const primary =
    spec?.primaryAction && primaryActionHref ? (
      <Button className="shrink-0" asChild>
        <Link href={primaryActionHref}>
          <Plus className="size-4" />
          {spec.primaryAction}
        </Link>
      </Button>
    ) : spec?.primaryAction && onPrimaryAction ? (
      <Button type="button" className="shrink-0" onClick={onPrimaryAction}>
        <Plus className="size-4" />
        {spec.primaryAction}
      </Button>
    ) : null;
  const topActions = actionsPlacement === 'top';
  return (
    <div
      className={cn(
        // On a phone the actions drop under the title; side by side they squeezed the title
        // to a few letters and pushed the buttons off-screen.
        topActions
          ? 'flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between'
          : 'flex flex-col justify-between gap-4 sm:flex-row sm:items-end',
        className,
      )}
    >
      <div className={cn('min-w-0', topActions && 'flex-1')}>
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-heading text-2xl font-bold tracking-tight md:text-[28px]">
            {heading}
          </h1>
          {spec?.readOnly ? <Badge variant="outline">Read only</Badge> : null}
          {meta}
        </div>
        {context ? (
          <p className="mt-1.5 max-w-2xl text-sm text-muted-foreground">{context}</p>
        ) : null}
      </div>
      {actions || primary || refresh ? (
        <div
          className={cn(
            'flex flex-wrap items-center gap-2 sm:shrink-0',
            topActions && 'sm:justify-end sm:pt-0.5',
          )}
        >
          {actions}
          {primary}
          {refresh ? <PageRefreshButton /> : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The page body every workspace sits in. The shell already caps the width, so
 * pages no longer pick their own 1400–1800px maximum or their own spacing.
 */
export function PageShell({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn('mx-auto w-full space-y-5', className)}>{children}</div>;
}
