'use client';

import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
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
import { Progress } from '@/components/ui/progress';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import {
  fetchOpenWork,
  handOverWork,
  workKindLabel,
  workWithoutOwnerKey,
  type OpenWork,
} from './handover-api';

const share = 'SHARE';
const leave = 'LEAVE';

const errorText: Record<string, string> = {
  PERMISSION_DENIED: 'You cannot manage this user: they are outside your scope or authority.',
  HANDOVER_RECEIVER_INVALID: 'That person can no longer take the work. Choose someone else.',
  INVALID_HANDOVER: 'Write a short reason (at least 5 characters).',
};

function receiverLabel(receiver: OpenWork['receivers'][number], canMove: number) {
  const covers =
    receiver.covers < canMove ? ` · can take ${receiver.covers.toLocaleString('en-IN')}` : '';
  return `${receiver.name} (${receiver.open_leads.toLocaleString('en-IN')} open leads${covers})`;
}

/**
 * Gives someone's open work to one colleague or shares it equally. With `disable` it is the
 * Disable user dialog: the work moves first, then the account is switched off.
 */
export function HandoverDialog({
  userId,
  userName,
  onlyOutOfReach = false,
  disable,
  errorMessage,
  onClose,
  onDone,
}: {
  userId: string;
  userName: string;
  /** Only the work they can no longer do after a role, branch or team change. */
  onlyOutOfReach?: boolean;
  disable?: () => Promise<unknown>;
  /** Plain text for an error thrown by `disable`. */
  errorMessage?: (error: unknown) => string;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const queryClient = useQueryClient();
  const [choice, setChoice] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [moved, setMoved] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ['user-open-work', userId, onlyOutOfReach],
    queryFn: ({ signal }) => fetchOpenWork(userId, onlyOutOfReach, signal),
    staleTime: 0,
    gcTime: 0,
  });
  const work = query.data;
  const pending = moved !== null;
  const selected = choice ?? (work?.receivers.length ? share : leave);
  const moving = Boolean(work?.can_move) && selected !== leave;
  const chosen = work?.receivers.find((receiver) => receiver.id === selected);
  const ready = Boolean(work) && (!moving || reason.trim().length >= 5) && (moving || disable);

  async function confirm() {
    if (!work) return;
    setError(null);
    setMoved(0);
    let done = 0;
    try {
      let left = work.total;
      if (moving) {
        const result = await handOverWork({
          userId,
          receiverId: selected === share ? null : selected,
          reason: reason.trim(),
          onlyOutOfReach,
          onProgress: (stillThere) => {
            done = work.total - stillThere;
            setMoved(done);
          },
        });
        left = result.left;
      }
      await disable?.();
      onDone(
        [
          disable ? `${userName} is disabled` : null,
          moving ? `${done.toLocaleString('en-IN')} open items handed over` : null,
          left ? `${left.toLocaleString('en-IN')} still with ${userName}` : null,
        ]
          .filter(Boolean)
          .join('. '),
      );
    } catch (caught) {
      const code = (caught as { message?: string } | null)?.message ?? '';
      const text =
        errorText[code] ?? errorMessage?.(caught) ?? 'The change failed. Try again in a moment.';
      setError(done ? `${done.toLocaleString('en-IN')} items were moved, then: ${text}` : text);
      void query.refetch();
    } finally {
      setMoved(null);
      void queryClient.invalidateQueries({ queryKey: workWithoutOwnerKey });
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>{disable ? 'Disable user' : 'Hand over open work'}</DialogTitle>
          <DialogDescription>
            {disable
              ? `${userName} can no longer sign in. Calls, finished work and history stay; you can enable them again later.`
              : onlyOutOfReach
                ? `${userName} can no longer work on these after the change.`
                : `Give the open work of ${userName} to someone who can finish it.`}
          </DialogDescription>
        </DialogHeader>
        {query.isPending ? <Skeleton className="h-40 w-full" /> : null}
        {query.isError ? (
          <Alert variant="destructive">
            <AlertDescription className="flex items-center justify-between gap-3">
              Their open work could not be counted.
              <Button size="sm" variant="outline" onClick={() => void query.refetch()}>
                Retry
              </Button>
            </AlertDescription>
          </Alert>
        ) : null}
        {work && !work.total ? (
          <p className="text-sm text-muted-foreground">{userName} has no open work to hand over.</p>
        ) : null}
        {work?.total ? (
          <div className="grid gap-4">
            <div className="grid gap-2">
              <p className="text-sm font-medium text-heading">Still open</p>
              <div className="flex flex-wrap gap-1.5">
                {work.kinds.map((kind) => (
                  <Badge key={kind.kind} variant="secondary">
                    {workKindLabel(kind.kind, kind.count)}
                  </Badge>
                ))}
              </div>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="handover-to">Give it to</Label>
              <Select
                value={selected}
                disabled={pending}
                onValueChange={(value) => setChoice(String(value))}
              >
                <SelectTrigger id="handover-to" className="[&>span]:truncate">
                  <SelectValue>
                    {chosen
                      ? receiverLabel(chosen, work.can_move)
                      : selected === share
                        ? 'Share equally across the team'
                        : 'Leave it for now'}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {work.can_move ? (
                    <SelectItem value={share}>Share equally across the team</SelectItem>
                  ) : null}
                  {work.receivers.map((receiver) => (
                    <SelectItem key={receiver.id} value={receiver.id}>
                      {receiverLabel(receiver, work.can_move)}
                    </SelectItem>
                  ))}
                  <SelectItem value={leave}>Leave it for now</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {moving
                  ? 'A lead takes its follow-ups, visits, quotations and bookings with it. Each new owner is notified.'
                  : work.can_move
                    ? 'Nobody will work on it until you hand it over. It stays listed on Users.'
                    : 'Nobody else in the same team or desk can take this work yet. Add or enable a colleague first.'}
              </p>
            </div>
            {moving ? (
              <div className="grid gap-1.5">
                <Label htmlFor="handover-reason">Reason</Label>
                <Textarea
                  id="handover-reason"
                  value={reason}
                  rows={2}
                  maxLength={500}
                  disabled={pending}
                  placeholder="For example: left the company on Friday"
                  onChange={(event) => setReason(event.target.value)}
                />
              </div>
            ) : null}
            {pending && moving ? (
              <div className="grid gap-1.5" aria-live="polite">
                <Progress value={work.can_move ? ((moved ?? 0) / work.can_move) * 100 : 0} />
                <p className="text-xs text-muted-foreground">
                  {(moved ?? 0).toLocaleString('en-IN')} moved. Keep this window open.
                </p>
              </div>
            ) : null}
          </div>
        ) : null}
        {error ? (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={pending} onClick={onClose}>
            {disable || moving ? 'Cancel' : 'Close'}
          </Button>
          {disable || work?.can_move ? (
            <Button
              type="button"
              variant={disable ? 'destructive' : 'default'}
              disabled={!ready || pending}
              onClick={() => void confirm()}
            >
              {pending
                ? 'Working…'
                : disable
                  ? moving
                    ? 'Hand over and disable'
                    : 'Disable user'
                  : 'Hand over'}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
