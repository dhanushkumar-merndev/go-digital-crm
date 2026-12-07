'use client';

import { useState, type ReactNode } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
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
import { Textarea } from '@/components/ui/textarea';

/**
 * The confirmation every high-impact Super Admin action goes through: say what will
 * happen, require a written reason (it lands in the audit log), and optionally a typed
 * phrase for the most dangerous ones. The server re-checks everything; this only stops
 * a misclick.
 */
export function ReasonDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  pendingLabel = 'Saving…',
  destructive = false,
  minReason = 5,
  confirmPhrase,
  children,
  error,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  confirmLabel: string;
  pendingLabel?: string;
  destructive?: boolean;
  minReason?: number;
  /** When set, the user must type this exactly before confirming. */
  confirmPhrase?: string;
  /** Extra fields shown above the reason. */
  children?: ReactNode;
  error?: string | null;
  onConfirm: (reason: string) => Promise<unknown> | unknown;
}) {
  const [reason, setReason] = useState('');
  const [phrase, setPhrase] = useState('');
  const [pending, setPending] = useState(false);

  const close = (next: boolean) => {
    if (pending) return;
    if (!next) {
      setReason('');
      setPhrase('');
    }
    onOpenChange(next);
  };
  const ready =
    reason.trim().length >= minReason && (!confirmPhrase || phrase.trim() === confirmPhrase);

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <form
          className="mt-2 grid gap-4"
          onSubmit={async (event) => {
            event.preventDefault();
            if (!ready || pending) return;
            setPending(true);
            try {
              await onConfirm(reason.trim());
              setReason('');
              setPhrase('');
            } finally {
              setPending(false);
            }
          }}
        >
          {children}
          <div className="grid gap-1.5">
            <Label htmlFor="platform-action-reason">Reason</Label>
            <Textarea
              id="platform-action-reason"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              minLength={minReason}
              maxLength={1000}
              rows={3}
              placeholder="Why this is being done. It is kept in the audit log."
              required
            />
            <span className="text-xs text-muted-foreground">
              At least {minReason} characters. Do not include passwords or secrets.
            </span>
          </div>
          {confirmPhrase ? (
            <div className="grid gap-1.5">
              <Label htmlFor="platform-action-phrase">
                Type <span className="font-mono">{confirmPhrase}</span> to confirm
              </Label>
              <Input
                id="platform-action-phrase"
                value={phrase}
                onChange={(event) => setPhrase(event.target.value)}
                autoComplete="off"
              />
            </div>
          ) : null}
          {error ? (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => close(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant={destructive ? 'destructive' : 'default'}
              disabled={!ready || pending}
            >
              {pending ? pendingLabel : confirmLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** A server error code mapped to plain text, or a generic line. */
export function platformErrorText(
  error: unknown,
  messages: Record<string, string>,
  fallback = 'The change was not saved. Try again.',
) {
  // A function error carries its stable code in `code`; a database error carries the SQLSTATE
  // there and the stable code in `message`. Either can name the entry.
  const candidate = error as { code?: unknown; message?: unknown } | null;
  for (const key of [candidate?.code, candidate?.message]) {
    if (typeof key === 'string' && messages[key]) return messages[key];
  }
  return fallback;
}
