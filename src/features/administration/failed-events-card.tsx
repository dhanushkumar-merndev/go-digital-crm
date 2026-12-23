'use client';

import { useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleCheck, RotateCw } from 'lucide-react';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { TablePagination, type TablePageSize } from '@/components/shared/table-pagination';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { toast } from '@/components/ui/toast';
import { platformErrorText, ReasonDialog } from '@/features/platform/reason-dialog';
import { formatDateTime } from '@/lib/format';
import {
  failedEventName,
  failedEventReason,
  fetchFailedEvents,
  ignoreFailedEvent,
  retryFailedEvents,
  type FailedEvent,
} from './failed-events-api';

const everyConnection = 'ALL';

const errorMessages = {
  PROVIDER_EVENT_NOT_FAILED: 'Someone already retried or ignored it. The list has been refreshed.',
  PROVIDER_EVENT_NOT_FOUND: 'You do not have access to this connection.',
  PERMISSION_DENIED: 'You do not have permission to change integrations.',
  MFA_REQUIRED: 'Sign in again with your authenticator code, then retry.',
};

/** Leads and messages a provider sent that did not reach the CRM (System Health). */
export function FailedEventsCard({ scopeKey }: { scopeKey: readonly unknown[] }) {
  const queryClient = useQueryClient();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<TablePageSize>(25);
  const [connection, setConnection] = useState(everyConnection);
  const [ignoring, setIgnoring] = useState<FailedEvent | null>(null);
  const [ignoreError, setIgnoreError] = useState<string | null>(null);
  const connectionId = connection === everyConnection ? null : connection;

  const query = useQuery({
    queryKey: ['failed-provider-events', ...scopeKey, connectionId, page, pageSize],
    queryFn: ({ signal }) => fetchFailedEvents({ page, pageSize, connectionId }, signal),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['failed-provider-events'] });
    void queryClient.invalidateQueries({ queryKey: ['tenant-health-extras'] });
  };
  const retry = useMutation({
    meta: { toast: false },
    mutationFn: retryFailedEvents,
    onSuccess: ({ retried }) => {
      setPage(1);
      toast.add({
        title: retried === 1 ? 'Queued again' : `${retried} queued again`,
        description: 'It runs within a minute. Anything that fails again comes back to this list.',
        type: 'success',
      });
    },
    onError: (error) =>
      toast.add({
        title: 'Not retried',
        description: platformErrorText(error, errorMessages),
        type: 'error',
      }),
    onSettled: refresh,
  });

  if (query.isPending) return <Skeleton className="h-48 w-full" />;
  if (query.isError)
    return (
      <ErrorState
        title="Failed events could not be loaded"
        description="Try again in a moment."
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );

  const { records, connections, total, can_manage: canManage } = query.data;
  const chosen = connections.find((item) => item.id === connectionId);
  return (
    <SectionCard
      flush
      title={`Failed and unmatched events${total ? ` (${total.toLocaleString('en-IN')})` : ''}`}
      description="Leads, messages and updates a provider sent that did not reach the CRM."
      action={
        connections.length ? (
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Select
              value={connection}
              onValueChange={(value) => {
                setConnection(String(value));
                setPage(1);
              }}
            >
              <SelectTrigger className="w-56 [&>span]:truncate" aria-label="Connection">
                <SelectValue>{chosen?.name ?? 'All connections'}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={everyConnection}>All connections</SelectItem>
                {connections.map((item) => (
                  <SelectItem key={item.id} value={item.id}>
                    {item.name} ({item.failed + item.unmatched})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {chosen && canManage ? (
              <Button
                size="sm"
                variant="outline"
                disabled={retry.isPending}
                onClick={() => retry.mutate({ connectionId: chosen.id })}
              >
                <RotateCw /> Retry all
              </Button>
            ) : null}
          </div>
        ) : undefined
      }
    >
      {records.length ? (
        <>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Received</TableHead>
                <TableHead>What came in</TableHead>
                <TableHead>Connection</TableHead>
                <TableHead>Branch</TableHead>
                <TableHead>Why it stopped</TableHead>
                {canManage ? <TableHead className="text-right">Action</TableHead> : null}
              </TableRow>
            </TableHeader>
            <TableBody>
              {records.map((event) => (
                <TableRow key={event.id}>
                  <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                    {formatDateTime(event.received_at)}
                  </TableCell>
                  <TableCell>
                    <p className="font-medium text-heading">{failedEventName(event.event_type)}</p>
                    <Badge variant={event.status === 'FAILED' ? 'destructive' : 'warning'}>
                      {event.status === 'FAILED' ? 'Failed' : 'Not matched'}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-sm">{event.connection_name}</TableCell>
                  <TableCell className="text-sm text-muted-foreground">
                    {event.branches.length ? event.branches.join(', ') : 'All branches'}
                  </TableCell>
                  <TableCell className="min-w-64 max-w-md whitespace-normal text-sm">
                    {failedEventReason(event.error_code)}
                  </TableCell>
                  {canManage ? (
                    <TableCell className="whitespace-nowrap text-right">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={retry.isPending}
                        onClick={() => retry.mutate({ eventId: event.id })}
                      >
                        <RotateCw /> Retry
                      </Button>{' '}
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setIgnoreError(null);
                          setIgnoring(event);
                        }}
                      >
                        Ignore
                      </Button>
                    </TableCell>
                  ) : null}
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <TablePagination
            page={page}
            pageSize={pageSize}
            total={total}
            onPageChange={setPage}
            onPageSizeChange={(size) => {
              setPageSize(size);
              setPage(1);
            }}
          />
        </>
      ) : (
        <EmptyState
          bare
          icon={CircleCheck}
          title="Nothing is stuck"
          description="Everything your providers sent has reached the CRM."
        />
      )}
      <ReasonDialog
        open={ignoring !== null}
        onOpenChange={(open) => !open && setIgnoring(null)}
        title="Ignore this event?"
        description="It leaves this list and is not retried. If it was a lead, the lead is not created."
        confirmLabel="Ignore event"
        error={ignoreError}
        onConfirm={async (reason) => {
          if (!ignoring) return;
          try {
            await ignoreFailedEvent(ignoring.id, reason);
            setIgnoring(null);
            toast.add({ title: 'Event ignored', type: 'success' });
          } catch (error) {
            setIgnoreError(platformErrorText(error, errorMessages));
          }
          refresh();
        }}
      />
    </SectionCard>
  );
}
