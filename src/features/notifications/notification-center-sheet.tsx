'use client';

import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowUpRight,
  BellRing,
  CheckCheck,
  ChevronLeft,
  ChevronRight,
  LoaderCircle,
  Search,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import { notificationDetailHref } from '@/lib/navigation/record-links';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { toast } from '@/components/ui/toast';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import type { RoleKey } from '@/config/navigation/types';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import { headerNotificationsKey, markHeaderNotificationRead } from './notification-api';
import { notificationResourceLabel, notificationVisual } from './notification-item-ui';
import {
  fetchNotificationPage,
  notificationWorkspaceKey,
  type NotificationStatusFilter,
} from './notification-workspace-api';

const statusOptions: ReadonlyArray<{ value: NotificationStatusFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'unread', label: 'Unread' },
  { value: 'read', label: 'Read' },
];

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? 'Time unavailable'
    : new Intl.DateTimeFormat('en-IN', {
        day: '2-digit',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'Asia/Kolkata',
      }).format(date);
}

export function NotificationCenterSheet({
  open,
  onOpenChange,
  role,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  role: RoleKey;
}) {
  const workspaceSession = useWorkspaceSession();
  const queryClient = useQueryClient();
  const router = useRouter();
  const [searchInput, setSearchInput] = useState('');
  const [status, setStatus] = useState<NotificationStatusFilter>('all');
  const [page, setPage] = useState(1);
  const search = useDebouncedValue(searchInput, 300);

  const [prevFilter, setPrevFilter] = useState({ search, status });
  if (prevFilter.search !== search || prevFilter.status !== status) {
    setPrevFilter({ search, status });
    setPage(1);
  }

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setSearchInput('');
      setStatus('all');
      setPage(1);
    }
    onOpenChange(nextOpen);
  };

  const queryKey = useMemo(
    () => [
      ...notificationWorkspaceKey,
      ...workspaceQueryScope(workspaceSession),
      'header-center',
      search,
      status,
      page,
    ],
    [workspaceSession, search, status, page],
  );
  const notifications = useQuery({
    queryKey,
    queryFn: ({ signal }) => fetchNotificationPage({ page, pageSize: 25, search, status, signal }),
    enabled: open && Boolean(workspaceSession?.userId),
    staleTime: 60_000,
  });
  const markRead = useMutation({
    meta: { toast: false },
    mutationFn: markHeaderNotificationRead,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: notificationWorkspaceKey });
      void queryClient.invalidateQueries({ queryKey: headerNotificationsKey });
    },
    onError: () => {
      toast.add({
        title: 'Could not update notification',
        description: 'Please try again in a moment.',
        type: 'error',
      });
    },
  });

  const openRelatedRecord = (
    notificationId: string,
    readAt: string | null,
    resourceType: string | null,
    resourceId: string | null,
  ) => {
    const href = notificationDetailHref(role, resourceType, resourceId);
    if (!href) return;
    if (!readAt) markRead.mutate(notificationId);
    onOpenChange(false);
    router.push(href);
  };

  return (
    <Sheet open={open} onOpenChange={handleOpenChange}>
      <SheetContent side="right" className="flex w-full max-w-xl flex-col p-0 sm:w-[540px]">
        <SheetHeader className="border-b bg-white px-5 py-4 pr-12">
          <div className="flex items-center gap-3">
            <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-blue-50 text-blue-600">
              <BellRing className="size-4" />
            </span>
            <div className="min-w-0">
              <SheetTitle className="text-base text-heading">Notification center</SheetTitle>
              <SheetDescription className="text-xs">
                Alerts, follow-up reminders and lead updates.
              </SheetDescription>
            </div>
          </div>
        </SheetHeader>
        <div className="flex flex-wrap items-center gap-2.5 border-b bg-slate-50/70 px-5 py-3">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
              className="h-9 bg-white pl-9 text-xs"
              placeholder="Search notifications"
              aria-label="Search notifications"
            />
          </div>
          <div
            role="tablist"
            aria-label="Filter notifications"
            className="inline-flex shrink-0 items-center rounded-lg border bg-white p-0.5"
          >
            {statusOptions.map((option) => {
              const active = status === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setStatus(option.value)}
                  className={cn(
                    'rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                    active
                      ? 'bg-blue-500 text-white shadow-xs'
                      : 'text-muted-foreground hover:text-heading',
                  )}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        </div>
        <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto bg-slate-50/40 p-4">
          {notifications.isPending ? (
            <div className="space-y-2.5" aria-label="Loading notification center">
              <div className="h-24 animate-pulse rounded-xl border bg-white" />
              <div className="h-24 animate-pulse rounded-xl border bg-white" />
              <div className="h-24 animate-pulse rounded-xl border bg-white" />
            </div>
          ) : notifications.isError ? (
            <div className="rounded-xl border bg-white p-8 text-center text-sm text-muted-foreground">
              Notifications could not be loaded. Try again in a moment.
            </div>
          ) : notifications.data?.records.length ? (
            notifications.data.records.map((record) => {
              const { icon: Icon, chipClass } = notificationVisual(
                record.event_type,
                record.resource_type,
              );
              const hasHref = Boolean(
                notificationDetailHref(role, record.resource_type, record.resource_id),
              );
              return (
                <article
                  key={record.id}
                  className={cn(
                    'rounded-xl border bg-white p-3.5 transition-colors',
                    !record.read_at && 'border-blue-200/80 bg-blue-50/30',
                  )}
                >
                  <div className="flex items-start gap-3">
                    <span
                      className={cn(
                        'mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg',
                        chipClass,
                      )}
                    >
                      <Icon className="size-4" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-start justify-between gap-2">
                        <p className="text-[13px] font-semibold text-heading">{record.title}</p>
                        <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
                          <span className="text-[11px] tabular-nums text-muted-foreground">
                            {formatDate(record.created_at)}
                          </span>
                          {!record.read_at ? (
                            <span className="size-2 rounded-full bg-blue-500" />
                          ) : null}
                        </div>
                      </div>
                      <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                        {record.body}
                      </p>
                      {!record.read_at || hasHref ? (
                        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                          {hasHref ? (
                            <button
                              type="button"
                              className="inline-flex items-center gap-1 text-xs font-semibold text-blue-600 hover:text-blue-700"
                              onClick={() =>
                                openRelatedRecord(
                                  record.id,
                                  record.read_at,
                                  record.resource_type,
                                  record.resource_id,
                                )
                              }
                            >
                              {notificationResourceLabel(record.resource_type)}
                              <ArrowUpRight className="size-3.5" />
                            </button>
                          ) : (
                            <span />
                          )}
                          {!record.read_at ? (
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 px-2 text-[11px] text-muted-foreground hover:bg-slate-100 hover:text-heading"
                              disabled={markRead.isPending}
                              onClick={() => markRead.mutate(record.id)}
                            >
                              <CheckCheck className="size-3.5" /> Mark read
                            </Button>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  </div>
                </article>
              );
            })
          ) : (
            <div className="flex flex-col items-center rounded-xl border bg-white p-10 text-center">
              <span className="grid size-11 place-items-center rounded-full bg-blue-50 text-blue-600">
                <CheckCheck className="size-5" />
              </span>
              <p className="mt-3 text-sm font-semibold text-heading">All caught up</p>
              <p className="mt-1 text-xs text-muted-foreground">
                No notifications match the current search or filter.
              </p>
            </div>
          )}
        </div>
        <div className="flex items-center justify-between border-t bg-white px-5 py-3">
          <Button
            variant="outline"
            size="sm"
            disabled={page === 1 || notifications.isFetching}
            onClick={() => setPage((current) => current - 1)}
          >
            <ChevronLeft className="size-4" /> Previous
          </Button>
          <span className="text-xs font-medium tabular-nums text-muted-foreground">
            {notifications.isFetching ? (
              <LoaderCircle className="size-4 animate-spin" />
            ) : (
              `Page ${page}`
            )}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={!notifications.data?.hasNext || notifications.isFetching}
            onClick={() => setPage((current) => current + 1)}
          >
            Next <ChevronRight className="size-4" />
          </Button>
        </div>
      </SheetContent>
    </Sheet>
  );
}
