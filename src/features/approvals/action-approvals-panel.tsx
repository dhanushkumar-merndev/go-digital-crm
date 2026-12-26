'use client';

import { useState } from 'react';
import Link from 'next/link';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, X } from 'lucide-react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { StatusBadge } from '@/components/shared/status-badge';
import { TablePagination, type TablePageSize } from '@/components/shared/table-pagination';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { platformErrorText } from '@/features/platform/reason-dialog';
import { formatDateTime } from '@/lib/format';
import { leadDetailHref } from '@/lib/navigation/record-links';
import {
  actionApprovalsKey,
  actionSummary,
  approverLabel,
  decideActionApproval,
  fetchActionApprovals,
  type ActionApproval,
} from './action-approvals-api';

const errors = {
  APPROVAL_ALREADY_DECIDED: 'Someone already answered this request.',
  APPROVAL_RECORD_CHANGED:
    'The lead has another owner since this was asked. Refuse it, and ask them to send it again.',
  APPROVAL_ABOVE_YOUR_ROLE: 'A higher role has to approve this.',
  DISTINCT_APPROVER_REQUIRED: 'You cannot approve your own request.',
  BOOKING_VERSION_CONFLICT: 'The booking changed just now. Try again.',
  ASSIGNEE_NOT_ELIGIBLE: 'That person can no longer take this lead. Refuse it with a note.',
  SALES_CONSULTANT_NOT_ELIGIBLE: 'That person can no longer take this lead. Refuse it with a note.',
  HANDOFF_NOT_CANCELLABLE: 'The lead has moved on and cannot go back. Refuse it with a note.',
};

function DecisionDialog({
  request,
  approve,
  onClose,
}: {
  request: ActionApproval;
  approve: boolean;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const [comment, setComment] = useState('');
  const decide = useMutation({
    meta: { toast: false },
    mutationFn: () =>
      decideActionApproval(request.id, approve ? 'APPROVED' : 'REJECTED', comment.trim()),
    onSuccess: () => {
      toast.add({
        type: 'success',
        title: approve ? 'Approved and done' : 'Not approved',
        description: `${request.requested_by ?? 'The person who asked'} gets a notification.`,
      });
      // The booking or lead changed too, so everything that lists them is read again.
      void client.invalidateQueries();
      onClose();
    },
  });
  return (
    <Dialog open onOpenChange={(open) => (open || decide.isPending ? undefined : onClose())}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>{approve ? 'Approve this request?' : 'Do not approve?'}</DialogTitle>
          <DialogDescription>
            {actionSummary(request.type, request.change)}
            {request.change.customer ? ` · ${request.change.customer}` : ''}.{' '}
            {approve ? 'It is carried out as soon as you approve.' : 'Nothing changes.'}
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            decide.mutate();
          }}
        >
          <p className="rounded-lg border bg-slate-50 p-3 text-sm">
            <span className="text-muted-foreground">Reason from {request.requested_by}:</span>{' '}
            {request.change.reason}
          </p>
          <div className="grid gap-1.5">
            <Label htmlFor="action-approval-comment">
              {approve ? 'Note (optional)' : 'Why not'}
            </Label>
            <Textarea
              id="action-approval-comment"
              rows={3}
              maxLength={500}
              value={comment}
              onChange={(event) => setComment(event.target.value)}
            />
          </div>
          {decide.isError ? (
            <p role="alert" className="text-sm text-destructive">
              {platformErrorText(
                decide.error,
                errors,
                'The decision was not saved. Refresh and check the record.',
              )}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={decide.isPending}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant={approve ? 'default' : 'destructive'}
              disabled={decide.isPending || (!approve && !comment.trim())}
            >
              {decide.isPending ? 'Saving…' : approve ? 'Approve' : 'Do not approve'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Booking cancellations and lead transfers that the approval rules hold back. */
export function ActionApprovalsPanel({ status }: { status: 'PENDING' | 'DECIDED' }) {
  const session = useWorkspaceSession();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<TablePageSize>(25);
  const [deciding, setDeciding] = useState<{ request: ActionApproval; approve: boolean } | null>(
    null,
  );
  const query = useQuery({
    queryKey: [...actionApprovalsKey, ...workspaceQueryScope(session), status, page, pageSize],
    queryFn: ({ signal }) => fetchActionApprovals(status, page, pageSize, signal),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
  const role = session?.roleKey ?? '';
  const pending = status === 'PENDING';
  return (
    <SectionCard
      title={pending ? 'Cancellations and transfers' : 'Answered requests'}
      description={
        pending
          ? 'Nothing happens to the booking or lead until someone approves.'
          : 'Who decided what, newest first.'
      }
      flush
    >
      {query.isPending ? (
        <Skeleton className="m-4 h-40" />
      ) : query.isError ? (
        <ErrorState
          title="Requests could not be loaded"
          description="Try again in a moment."
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : !query.data.records.length ? (
        <EmptyState
          bare
          title={pending ? 'Nothing is waiting' : 'No answered requests yet'}
          description="A Client Admin chooses what needs approval in Targets & Approval Rules."
        />
      ) : (
        <>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Request</TableHead>
                  <TableHead>Reason</TableHead>
                  <TableHead>Asked by</TableHead>
                  <TableHead>Branch</TableHead>
                  <TableHead className="text-right">{pending ? 'Action' : 'Decision'}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {query.data.records.map((record) => (
                  <TableRow key={record.id}>
                    <TableCell className="min-w-56">
                      <p className="font-medium">{actionSummary(record.type, record.change)}</p>
                      {record.type === 'LEAD_TRANSFER' ? (
                        <Link
                          className="text-xs text-blue-700 hover:underline"
                          href={leadDetailHref(role, record.resource_id)}
                        >
                          {record.change.customer}
                        </Link>
                      ) : (
                        <p className="text-xs text-muted-foreground">{record.change.customer}</p>
                      )}
                    </TableCell>
                    <TableCell className="min-w-48 max-w-80 whitespace-normal break-words">
                      {record.change.reason}
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      {record.requested_by}
                      <p className="text-xs text-muted-foreground">
                        {formatDateTime(record.requested_at)}
                      </p>
                    </TableCell>
                    <TableCell>{record.branch_name}</TableCell>
                    <TableCell className="text-right">
                      {!pending ? (
                        <div className="inline-flex flex-col items-end gap-1">
                          <StatusBadge value={record.status} />
                          <span className="text-xs text-muted-foreground">
                            {record.decided_by} · {formatDateTime(record.decided_at)}
                          </span>
                          {record.comment ? (
                            <span className="max-w-64 whitespace-normal text-xs">
                              {record.comment}
                            </span>
                          ) : null}
                        </div>
                      ) : record.can_decide ? (
                        <div className="inline-flex gap-2">
                          <Button
                            size="sm"
                            onClick={() => setDeciding({ request: record, approve: true })}
                          >
                            <Check className="size-4" /> Approve
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => setDeciding({ request: record, approve: false })}
                          >
                            <X className="size-4" /> Refuse
                          </Button>
                        </div>
                      ) : (
                        <span className="text-xs text-muted-foreground">
                          Needs the {approverLabel(record.approver_role)}
                        </span>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <TablePagination
            page={page}
            pageSize={pageSize}
            total={query.data.total}
            onPageChange={setPage}
            onPageSizeChange={(size) => {
              setPageSize(size);
              setPage(1);
            }}
          />
        </>
      )}
      {deciding ? <DecisionDialog {...deciding} onClose={() => setDeciding(null)} /> : null}
    </SectionCard>
  );
}
