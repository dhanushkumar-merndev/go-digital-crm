'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Plus } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { EmptyState } from '@/components/shared/page-states';
import { TablePagination } from '@/components/shared/table-pagination';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DatePickerInput } from '@/components/ui/date-picker-input';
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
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
import {
  fetchPlatformAiCreditLedger,
  grantPlatformCredits,
  type PlatformAiCreditLedgerCursor,
} from './platform-ai-usage-workspace-api';
import {
  classifyPlatformAiCreditAllocationFailure,
  platformAiCreditAllocationFailureDescription,
} from './platform-ai-usage-query';

const number = new Intl.NumberFormat('en-IN');
const dateTime = new Intl.DateTimeFormat('en-IN', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});
const dateOnly = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium' });

export type CreditTarget = { id: string; name: string; balance: number };

/** Every query a grant changes: lists, the dealership page, the ledger, the dashboard. */
export function invalidateCreditQueries(
  queryClient: ReturnType<typeof useQueryClient>,
  organizationId: string,
) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: ['platform-ai-usage-workspace'] }),
    queryClient.invalidateQueries({ queryKey: ['platform-ai-credit-ledger', organizationId] }),
    queryClient.invalidateQueries({ queryKey: ['platform-tenant-credit-detail', organizationId] }),
    queryClient.invalidateQueries({ queryKey: ['platform-dealerships'] }),
    queryClient.invalidateQueries({ queryKey: ['platform-dashboard'] }),
  ]);
}

/** Grants above this are typed a second time on the confirm step. */
const LARGE_CREDIT_CHANGE = 50_000;

/** Matches the server rule in grant_platform_credits: at least two letters in a row. */
function reasonHasWords(reason: string) {
  return /\p{L}{2,}/u.test(reason);
}

/**
 * Add or adjust a dealership's Credits in two steps: fill in, then confirm the balance
 * before and after. The request id is kept across retries so a timeout never adds twice.
 */
export function CreditGrantDialog({
  organization,
  onClose,
}: {
  organization: CreditTarget;
  onClose: () => void;
}) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [type, setType] = useState<'ALLOCATION' | 'ADJUSTMENT'>('ALLOCATION');
  const [amount, setAmount] = useState('');
  const [direction, setDirection] = useState<'add' | 'remove'>('add');
  const [reason, setReason] = useState('');
  const [reference, setReference] = useState('');
  const [expiresOn, setExpiresOn] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [retyped, setRetyped] = useState('');
  const [requestId] = useState(() => crypto.randomUUID());
  const [tomorrow] = useState(() => new Date(Date.now() + 86_400_000).toISOString().slice(0, 10));

  const magnitude = Math.floor(Number(amount));
  const signed = type === 'ADJUSTMENT' && direction === 'remove' ? -magnitude : magnitude;
  const after = organization.balance + (Number.isFinite(signed) ? signed : 0);
  const valid =
    Number.isFinite(magnitude) &&
    magnitude >= 1 &&
    magnitude <= 10_000_000 &&
    reason.trim().length >= 5 &&
    reasonHasWords(reason) &&
    after >= 0;
  // A large change is typed twice, so an extra digit cannot slip through.
  const large = magnitude > LARGE_CREDIT_CHANGE;
  const retypeOk = !large || Number(retyped.replace(/[\s,]/g, '')) === magnitude;

  const mutation = useMutation({
    meta: { toast: false },
    mutationFn: grantPlatformCredits,
    onSuccess: async (result) => {
      toast.add({
        type: 'success',
        title: result.type === 'ALLOCATION' ? 'Credits added' : 'Balance adjusted',
        description: `${organization.name}: ${number.format(result.balance_before)} → ${number.format(result.balance)} Credits.`,
      });
      await invalidateCreditQueries(queryClient, organization.id);
      onClose();
    },
    onError: (error) => {
      const failure = classifyPlatformAiCreditAllocationFailure(error);
      toast.add({
        type: 'error',
        title: failure === 'UNKNOWN' ? 'Result not confirmed' : 'Credits not changed',
        description: platformAiCreditAllocationFailureDescription(failure),
        actionProps:
          failure === 'MFA_REQUIRED'
            ? { children: 'Verify MFA', onClick: () => router.push('/access/mfa') }
            : undefined,
      });
      if (failure !== 'UNKNOWN') setConfirming(false);
    },
  });

  return (
    <Dialog open onOpenChange={(open) => !open && !mutation.isPending && onClose()}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>
            {confirming ? 'Confirm Credits change' : 'Add or adjust Credits'}
          </DialogTitle>
          <DialogDescription>
            {organization.name} · current balance {number.format(organization.balance)} Credits.
            Every change is a new ledger row; nothing is edited or deleted.
          </DialogDescription>
        </DialogHeader>
        {confirming ? (
          <div className="grid gap-4">
            <div className="flex items-center justify-center gap-4 rounded-lg border p-5 text-center">
              <div>
                <p className="text-xs text-muted-foreground">Before</p>
                <p className="text-2xl font-semibold">{number.format(organization.balance)}</p>
              </div>
              <ArrowRight className="size-5 text-muted-foreground" />
              <div>
                <p className="text-xs text-muted-foreground">After</p>
                <p className="text-2xl font-semibold">{number.format(after)}</p>
              </div>
            </div>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
              <dt className="text-muted-foreground">Type</dt>
              <dd>{type === 'ALLOCATION' ? 'Allocation' : 'Adjustment'}</dd>
              <dt className="text-muted-foreground">Change</dt>
              <dd className={signed < 0 ? 'text-destructive' : 'text-emerald-700'}>
                {signed > 0 ? '+' : ''}
                {number.format(signed)}
              </dd>
              {reference.trim() ? (
                <>
                  <dt className="text-muted-foreground">Reference</dt>
                  <dd>{reference.trim()}</dd>
                </>
              ) : null}
              {type === 'ALLOCATION' && expiresOn ? (
                <>
                  <dt className="text-muted-foreground">Expires</dt>
                  <dd>{dateOnly.format(new Date(`${expiresOn}T23:59:59`))} (unspent part)</dd>
                </>
              ) : null}
              <dt className="text-muted-foreground">Reason</dt>
              <dd>{reason.trim()}</dd>
            </dl>
            {large ? (
              <div className="grid gap-1.5 rounded-lg border border-amber-200 bg-amber-50 p-3">
                <Label htmlFor="credit-retype">
                  This is a large change. Type the amount again to confirm:{' '}
                  {number.format(magnitude)}
                </Label>
                <Input
                  id="credit-retype"
                  inputMode="numeric"
                  value={retyped}
                  onChange={(event) => setRetyped(event.target.value)}
                  autoComplete="off"
                />
              </div>
            ) : null}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={mutation.isPending}
                onClick={() => {
                  setConfirming(false);
                  setRetyped('');
                }}
              >
                Back
              </Button>
              <Button
                type="button"
                variant={signed < 0 ? 'destructive' : 'default'}
                disabled={mutation.isPending || !retypeOk}
                onClick={() =>
                  mutation.mutate({
                    organizationId: organization.id,
                    type,
                    amount: signed,
                    reason,
                    reference,
                    expiresAt:
                      type === 'ALLOCATION' && expiresOn
                        ? new Date(`${expiresOn}T23:59:59`).toISOString()
                        : null,
                    requestId,
                  })
                }
              >
                {mutation.isPending ? 'Saving…' : 'Confirm'}
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <form
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (valid) setConfirming(true);
            }}
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="grid gap-1.5">
                <Label>Type</Label>
                <Select
                  value={type}
                  onValueChange={(value) => {
                    setType(value as typeof type);
                    if (value === 'ALLOCATION') setDirection('add');
                  }}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="ALLOCATION">Allocation (package, top-up)</SelectItem>
                    <SelectItem value="ADJUSTMENT">Adjustment (correction)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {type === 'ADJUSTMENT' ? (
                <div className="grid gap-1.5">
                  <Label>Direction</Label>
                  <Select
                    value={direction}
                    onValueChange={(value) => setDirection(value as typeof direction)}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="add">Add Credits</SelectItem>
                      <SelectItem value="remove">Remove Credits</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              ) : (
                <div className="grid gap-1.5">
                  <Label htmlFor="credit-expiry">Expires on (optional)</Label>
                  <DatePickerInput
                    id="credit-expiry"
                    min={tomorrow}
                    value={expiresOn}
                    placeholder="No expiry"
                    onChange={setExpiresOn}
                  />
                </div>
              )}
              <div className="grid gap-1.5">
                <Label htmlFor="credit-amount">Credits</Label>
                <Input
                  id="credit-amount"
                  type="number"
                  min={1}
                  max={10_000_000}
                  step={1}
                  inputMode="numeric"
                  value={amount}
                  onChange={(event) => setAmount(event.target.value)}
                  placeholder="e.g. 5000"
                  required
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="credit-reference">Reference (optional)</Label>
                <Input
                  id="credit-reference"
                  value={reference}
                  maxLength={120}
                  onChange={(event) => setReference(event.target.value)}
                  placeholder="Invoice or order number"
                />
              </div>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="credit-reason">Reason</Label>
              <Textarea
                id="credit-reason"
                value={reason}
                minLength={5}
                maxLength={500}
                rows={2}
                onChange={(event) => setReason(event.target.value)}
                placeholder="e.g. December package"
                required
              />
              {reason.trim().length >= 5 && !reasonHasWords(reason) ? (
                <p className="text-xs text-destructive">
                  Say why in words, for example December package or Refund for failed calls.
                </p>
              ) : null}
            </div>
            {after < 0 && magnitude > 0 ? (
              <Alert variant="destructive">
                <AlertDescription>
                  That would take the balance below zero. The most you can remove is{' '}
                  {number.format(organization.balance)}.
                </AlertDescription>
              </Alert>
            ) : null}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" disabled={!valid}>
                <Plus className="size-4" />
                Review change
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

const typeVariant = {
  ALLOCATION: 'success',
  ADJUSTMENT: 'warning',
  CONSUMPTION: 'secondary',
  REVERSAL: 'outline',
} as const;

/** The append-only ledger, newest first, with the balance after each row. Keyset pages. */
export function CreditLedgerTable({ organizationId }: { organizationId: string }) {
  const [cursorHistory, setCursorHistory] = useState<Array<PlatformAiCreditLedgerCursor | null>>([
    null,
  ]);
  const cursor = cursorHistory[cursorHistory.length - 1] ?? null;
  const page = cursorHistory.length;
  const query = useQuery({
    queryKey: ['platform-ai-credit-ledger', organizationId, cursor],
    queryFn: ({ signal }) => fetchPlatformAiCreditLedger({ organizationId, cursor, signal }),
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });
  const data = query.data;
  if (query.isError)
    return (
      <p className="p-4 text-sm text-destructive">
        The ledger could not be loaded. Verify your authenticator code and retry.
      </p>
    );
  if (data && !data.entries.length)
    return (
      <EmptyState
        title="No Credits activity yet"
        description="Allocations and usage appear here."
      />
    );
  return (
    <div className={query.isFetching ? 'opacity-65' : undefined}>
      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Time</TableHead>
              <TableHead>Type</TableHead>
              <TableHead>Feature</TableHead>
              <TableHead className="text-right">Credits</TableHead>
              <TableHead className="text-right">Balance</TableHead>
              <TableHead>By / user</TableHead>
              <TableHead>Reason · reference</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data?.entries.map((entry) => (
              <TableRow key={entry.id}>
                <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                  {dateTime.format(new Date(entry.created_at))}
                </TableCell>
                <TableCell>
                  <Badge variant={typeVariant[entry.transaction_type]}>
                    {entry.transaction_type.toLowerCase()}
                  </Badge>
                  {entry.expires_at ? (
                    <p className="mt-1 text-[11px] text-muted-foreground">
                      expires {dateOnly.format(new Date(entry.expires_at))}
                    </p>
                  ) : null}
                </TableCell>
                <TableCell className="text-xs">
                  {entry.feature?.replaceAll('_', ' ').toLowerCase() ?? '—'}
                </TableCell>
                <TableCell
                  className={
                    entry.amount > 0
                      ? 'text-right font-medium text-emerald-700'
                      : 'text-right font-medium'
                  }
                >
                  {entry.amount > 0 ? '+' : ''}
                  {number.format(entry.amount)}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {entry.balance_after === undefined ? '—' : number.format(entry.balance_after)}
                </TableCell>
                <TableCell className="text-xs">
                  {entry.user_name ?? entry.created_by_name}
                </TableCell>
                <TableCell className="max-w-72 text-xs text-muted-foreground">
                  <p className="truncate">{entry.reason}</p>
                  <p className="truncate font-mono text-[11px]">{entry.reference_id}</p>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <TablePagination
        page={page}
        pageSize={25}
        hasNextPage={Boolean(data?.has_more && data.next_cursor)}
        onPageChange={(next) => {
          if (next < page) setCursorHistory((value) => value.slice(0, -1));
          else if (data?.next_cursor) setCursorHistory((value) => [...value, data.next_cursor]);
        }}
      />
    </div>
  );
}
