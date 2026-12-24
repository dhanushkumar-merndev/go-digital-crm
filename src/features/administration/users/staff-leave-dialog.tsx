'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarOff } from 'lucide-react';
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
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast';
import { platformErrorText } from '@/features/platform/reason-dialog';
import { formatDayMonth } from '@/lib/format';
import {
  cancelStaffLeave,
  fetchStaffLeave,
  saveStaffLeave,
  staffLeaveKey,
} from './staff-leave-api';

const errors = {
  INVALID_LEAVE: 'Choose a last day that is on or after the first day, and not in the past.',
  LEAVE_OVERLAPS: 'This person already has leave on one of these days.',
  LEAVE_NOT_FOUND: 'This leave was already cancelled.',
  PERMISSION_DENIED: 'You cannot manage this user: they are outside your scope or authority.',
};

const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
const period = (from: string, to: string) =>
  from === to ? formatDayMonth(from) : `${formatDayMonth(from)} – ${formatDayMonth(to)}`;

/** Sets the days someone is away. New leads skip them on those days and come back afterwards. */
export function StaffLeaveDialog({
  userId,
  userName,
  onClose,
  onHandover,
}: {
  userId: string;
  userName: string;
  onClose: () => void;
  /** Opens the handover of their open work. */
  onHandover: () => void;
}) {
  const client = useQueryClient();
  const [startsOn, setStartsOn] = useState(today);
  const [endsOn, setEndsOn] = useState(today);
  const [note, setNote] = useState('');
  const [saved, setSaved] = useState(false);
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const leave = useQuery({
    queryKey: [...staffLeaveKey, userId],
    queryFn: ({ signal }) => fetchStaffLeave(userId, signal),
    staleTime: 0,
  });
  const refresh = () => client.invalidateQueries({ queryKey: staffLeaveKey });
  const save = useMutation({
    meta: { toast: false },
    mutationFn: () => saveStaffLeave({ userId, startsOn, endsOn, note, requestId }),
    onSuccess: () => {
      setSaved(true);
      setNote('');
      setRequestId(crypto.randomUUID());
      void refresh();
    },
  });
  const cancel = useMutation({
    meta: { toast: false },
    mutationFn: cancelStaffLeave,
    onSuccess: () => {
      setSaved(false);
      toast.add({ type: 'success', title: 'Leave cancelled. New leads can reach them again.' });
      void refresh();
    },
  });
  const failure = save.error ?? cancel.error;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>Leave for {userName}</DialogTitle>
          <DialogDescription>
            New leads skip them on these days and reach them again by themselves afterwards. They
            can still sign in, and the leads they already have stay with them.
          </DialogDescription>
        </DialogHeader>
        {leave.isPending ? (
          <Skeleton className="h-12 w-full" />
        ) : leave.isError ? (
          <Alert variant="destructive">
            <AlertDescription>
              Their leave could not be loaded. Close this and try again.
            </AlertDescription>
          </Alert>
        ) : leave.data.length ? (
          <ul className="divide-y rounded-lg border">
            {leave.data.map((row) => (
              <li
                key={row.id}
                className="flex items-center justify-between gap-3 px-3 py-2 text-sm"
              >
                <span className="min-w-0">
                  <span className="font-medium">{period(row.starts_on, row.ends_on)}</span>
                  {row.now ? (
                    <Badge variant="warning" className="ml-2">
                      On leave now
                    </Badge>
                  ) : null}
                  {row.note ? (
                    <span className="block truncate text-xs text-muted-foreground">{row.note}</span>
                  ) : null}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={cancel.isPending}
                  onClick={() => cancel.mutate(row.id)}
                >
                  Cancel leave
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
        {saved ? (
          <Alert variant="success">
            <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
              Leave saved. Should someone else take their open work meanwhile?
              <Button size="sm" variant="outline" onClick={onHandover}>
                Hand over open work
              </Button>
            </AlertDescription>
          </Alert>
        ) : null}
        <form
          id="staff-leave"
          className="grid gap-4 sm:grid-cols-2"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate();
          }}
        >
          <div className="grid gap-1.5">
            <Label htmlFor="leave-from">First day</Label>
            <Input
              id="leave-from"
              type="date"
              required
              value={startsOn}
              onChange={(event) => {
                setStartsOn(event.target.value);
                if (event.target.value > endsOn) setEndsOn(event.target.value);
              }}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="leave-to">Last day</Label>
            <Input
              id="leave-to"
              type="date"
              required
              min={startsOn}
              value={endsOn}
              onChange={(event) => setEndsOn(event.target.value)}
            />
          </div>
          <div className="grid gap-1.5 sm:col-span-2">
            <Label htmlFor="leave-note">Note (optional)</Label>
            <Input
              id="leave-note"
              maxLength={200}
              value={note}
              onChange={(event) => setNote(event.target.value)}
            />
          </div>
        </form>
        {failure ? (
          <Alert variant="destructive">
            <AlertDescription>{platformErrorText(failure, errors)}</AlertDescription>
          </Alert>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            Close
          </Button>
          <Button type="submit" form="staff-leave" disabled={save.isPending || endsOn < startsOn}>
            <CalendarOff className="size-4" />
            {save.isPending ? 'Saving…' : 'Save leave'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
