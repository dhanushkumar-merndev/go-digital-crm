'use client';

import type { ReactNode } from 'react';
import { ErrorState } from '@/components/shared/page-states';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

type PageQuery<T> = {
  data: T | undefined;
  isError: boolean;
  isFetching: boolean;
  isPlaceholderData: boolean;
  refetch: () => unknown;
};

/** One query for a Super Admin page: its skeleton, its error with retry, or the page. */
export function PlatformBody<T>({
  query,
  what,
  reference,
  children,
}: {
  query: PageQuery<T>;
  what: string;
  reference: string;
  children: (data: T) => ReactNode;
}) {
  if (query.data !== undefined)
    return (
      <div className={cn('space-y-5 transition-opacity', query.isPlaceholderData && 'opacity-60')}>
        {children(query.data)}
      </div>
    );
  if (query.isError)
    return (
      <ErrorState
        title={`${what} could not be loaded`}
        description="Try again. If it keeps failing, sign out and in again."
        reference={reference}
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );
  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        {Array.from({ length: 4 }, (_, index) => (
          <Skeleton key={index} className="h-28" />
        ))}
      </div>
      <Skeleton className="h-72" />
      <Skeleton className="h-64" />
    </div>
  );
}
