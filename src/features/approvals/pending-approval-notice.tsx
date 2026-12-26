'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Hourglass } from 'lucide-react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui/toast';
import { platformErrorText } from '@/features/platform/reason-dialog';
import { formatDateTime } from '@/lib/format';
import {
  actionApprovalsKey,
  actionSummary,
  approverLabel,
  fetchPendingApproval,
  withdrawApproval,
} from './action-approvals-api';

/** A request waiting on this booking or lead, on the record itself. Nothing shows without one. */
export function PendingApprovalNotice({
  resourceType,
  recordId,
}: {
  resourceType: 'booking' | 'lead';
  recordId: string;
}) {
  const client = useQueryClient();
  const session = useWorkspaceSession();
  const pending = useQuery({
    queryKey: [...actionApprovalsKey, ...workspaceQueryScope(session), resourceType, recordId],
    queryFn: ({ signal }) => fetchPendingApproval(resourceType, recordId, signal),
    staleTime: 30_000,
  }).data;
  const withdraw = useMutation({
    meta: { toast: false },
    mutationFn: withdrawApproval,
    onSuccess: () => toast.add({ type: 'success', title: 'Request withdrawn' }),
    onError: (error) =>
      toast.add({
        type: 'error',
        title: platformErrorText(error, {
          APPROVAL_ALREADY_DECIDED: 'This request was already answered.',
        }),
      }),
    onSettled: () => void client.invalidateQueries({ queryKey: actionApprovalsKey }),
  });
  if (!pending) return null;
  return (
    <div
      role="status"
      className="flex flex-wrap items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"
    >
      <Hourglass className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0 flex-1">
        <p className="font-medium">
          Waiting for the {approverLabel(pending.approver_role)}:{' '}
          {actionSummary(pending.type, pending.change)}
        </p>
        <p className="mt-0.5 break-words text-xs">
          Asked by {pending.mine ? 'you' : (pending.requested_by ?? 'a colleague')} on{' '}
          {formatDateTime(pending.requested_at)}. Reason: {pending.change.reason}
        </p>
      </div>
      {pending.mine ? (
        <Button
          size="sm"
          variant="outline"
          disabled={withdraw.isPending}
          onClick={() => withdraw.mutate(pending.id)}
        >
          {withdraw.isPending ? 'Withdrawing…' : 'Withdraw'}
        </Button>
      ) : null}
    </div>
  );
}
