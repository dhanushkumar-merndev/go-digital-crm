'use client';

import { useState } from 'react';
import Link from 'next/link';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Search } from 'lucide-react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { TablePagination, type TablePageSize } from '@/components/shared/table-pagination';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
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
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import { formatDate, formatDateTime } from '@/lib/format';
import { customerDetailHref } from '@/lib/navigation/record-links';
import { cn } from '@/lib/utils';
import {
  customerMergeKey,
  fetchCustomerMerges,
  fetchDuplicateCustomers,
  markNotDuplicate,
  mergeCustomers,
  undoCustomerMerge,
  type CustomerMerge,
  type DuplicatePair,
  type MergeCard,
} from './customer-merge-api';

const errors = {
  CUSTOMER_MERGE_ADMIN_REQUIRED: 'Only an all-branches admin can merge customers.',
  CUSTOMER_NOT_FOUND: 'One of these customers was already merged or removed. Refresh the list.',
  MERGE_CANNOT_BE_UNDONE: 'This merge can no longer be undone.',
  MERGE_LATER_MERGE_FIRST: 'Undo the newer merge into this customer first.',
  MERGE_CAR_USED_SINCE:
    'A car of one customer is now used in work of the other, so they cannot be split again.',
};
const count = (value: number, one: string) =>
  `${value.toLocaleString('en-IN')} ${value === 1 ? one : `${one}s`}`;

function CustomerCard({ card, role }: { card: MergeCard; role: string }) {
  return (
    <div className="min-w-0 text-sm">
      <Link
        href={customerDetailHref(role, card.id)}
        className="font-semibold hover:text-primary hover:underline"
      >
        {card.full_name}
      </Link>
      <p className="mt-0.5 break-words text-muted-foreground">
        {card.primary_phone ?? 'No phone'}
        {card.primary_email ? ` · ${card.primary_email}` : ''}
      </p>
      <p className="mt-0.5 text-xs text-muted-foreground">
        {count(card.leads, 'lead')} · {count(card.bookings, 'booking')} ·{' '}
        {count(card.vehicles, 'car')} · since {formatDate(card.created_at)}
      </p>
      {card.branches.length ? (
        <p className="mt-0.5 text-xs text-muted-foreground">{card.branches.join(', ')}</p>
      ) : null}
    </div>
  );
}

function MergeDialog({
  pair,
  onClose,
  onMerged,
}: {
  pair: DuplicatePair;
  onClose: () => void;
  onMerged: () => void;
}) {
  const cards = [pair.first, pair.second];
  // The record with more history is the one to keep, unless the person picks the other.
  const [keepId, setKeepId] = useState(() => {
    const weight = (card: MergeCard) => card.bookings * 1000 + card.leads;
    return weight(pair.second) > weight(pair.first) ? pair.second.id : pair.first.id;
  });
  const [error, setError] = useState<string | null>(null);
  const keep = cards.find((card) => card.id === keepId)!;
  const gone = cards.find((card) => card.id !== keepId)!;
  return (
    <ReasonDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Merge these two customers?"
      description="Leads, calls, messages, bookings, cars, cases and documents of both end up on the record you keep. You can undo this for 30 days."
      confirmLabel="Merge customers"
      pendingLabel="Merging…"
      error={error}
      onConfirm={async (reason) => {
        setError(null);
        try {
          await mergeCustomers({ keepId, removeId: gone.id, reason });
        } catch (cause) {
          setError(platformErrorText(cause, errors, 'The customers were not merged. Try again.'));
          return;
        }
        toast.add({
          type: 'success',
          title: 'Customers merged',
          description: `Everything is on ${keep.full_name} now.`,
        });
        onMerged();
      }}
    >
      <fieldset className="grid gap-2">
        <legend className="mb-1.5 text-sm font-medium">Which record do you keep?</legend>
        {cards.map((card) => (
          <label
            key={card.id}
            className={cn(
              'flex cursor-pointer gap-3 rounded-lg border p-3 text-sm',
              card.id === keepId && 'border-blue-500 bg-blue-50/50',
            )}
          >
            <input
              type="radio"
              name="merge-keep"
              className="mt-1"
              checked={card.id === keepId}
              onChange={() => setKeepId(card.id)}
            />
            <span className="min-w-0">
              <span className="font-medium">{card.full_name}</span>
              <span className="block break-words text-muted-foreground">
                {card.primary_phone ?? 'No phone'}
                {card.primary_email ? ` · ${card.primary_email}` : ''}
              </span>
              <span className="block text-xs text-muted-foreground">
                {count(card.leads, 'lead')} · {count(card.bookings, 'booking')} · since{' '}
                {formatDate(card.created_at)}
              </span>
            </span>
          </label>
        ))}
      </fieldset>
      <p className="text-xs text-muted-foreground">
        The name, phone and email of {keep.full_name} stay. A different number or email of the other
        record is kept as an extra contact, and empty details are filled from it.
      </p>
    </ReasonDialog>
  );
}

/** Pairs with the same phone or email. A person always decides (AGENTS.md §0.11). */
export function CustomerDuplicatesPanel({ role }: { role: string }) {
  const client = useQueryClient();
  const session = useWorkspaceSession();
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<TablePageSize>(25);
  const [merging, setMerging] = useState<DuplicatePair | null>(null);
  const term = useDebouncedValue(search.trim(), 300);
  const query = useQuery({
    queryKey: [
      ...customerMergeKey,
      'duplicates',
      ...workspaceQueryScope(session),
      term,
      page,
      pageSize,
    ],
    queryFn: ({ signal }) => fetchDuplicateCustomers(term, page, pageSize, signal),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
  const dismiss = useMutation({
    meta: { toast: false },
    mutationFn: (pair: DuplicatePair) => markNotDuplicate(pair.first.id, pair.second.id),
    onSuccess: () => toast.add({ type: 'success', title: 'Kept as two customers' }),
    onError: (error) => toast.add({ type: 'error', title: platformErrorText(error, errors) }),
    onSettled: () => void client.invalidateQueries({ queryKey: customerMergeKey }),
  });
  return (
    <SectionCard
      title="Possible duplicates"
      description="Two customers with the same phone or email. Family members can share a number, so check before you merge."
      flush
    >
      <div className="border-b p-4">
        <div className="relative max-w-md">
          <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            className="pl-9"
            aria-label="Search duplicates"
            placeholder="Search name, phone or email"
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
              setPage(1);
            }}
          />
        </div>
      </div>
      {query.isPending ? (
        <Skeleton className="m-4 h-64" />
      ) : query.isError ? (
        <ErrorState
          title="Duplicates could not be loaded"
          description="Try again in a moment."
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : !query.data.records.length ? (
        <EmptyState
          bare
          title={term ? 'No duplicates match' : 'No duplicates found'}
          description="A new pair appears here when two customers share a phone or email."
        />
      ) : (
        <>
          <ul className="divide-y">
            {query.data.records.map((pair) => (
              <li
                key={`${pair.first.id}-${pair.second.id}`}
                className="grid items-start gap-4 px-4 py-3.5 md:grid-cols-[1fr_1fr_auto]"
              >
                <CustomerCard card={pair.first} role={role} />
                <CustomerCard card={pair.second} role={role} />
                <div className="flex flex-wrap items-center gap-2 md:justify-end">
                  {pair.reasons.map((reason) => (
                    <Badge key={reason} variant="secondary">
                      Same {reason === 'PHONE' ? 'phone' : 'email'}
                    </Badge>
                  ))}
                  <Button size="sm" onClick={() => setMerging(pair)}>
                    Merge
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={dismiss.isPending}
                    onClick={() => dismiss.mutate(pair)}
                  >
                    Not the same person
                  </Button>
                </div>
              </li>
            ))}
          </ul>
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
      {merging ? (
        <MergeDialog
          pair={merging}
          onClose={() => setMerging(null)}
          onMerged={() => {
            setMerging(null);
            // Leads, bookings and cases of both customers moved, so every list is read again.
            void client.invalidateQueries();
          }}
        />
      ) : null}
    </SectionCard>
  );
}

export function CustomerMergesPanel({ role }: { role: string }) {
  const client = useQueryClient();
  const session = useWorkspaceSession();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<TablePageSize>(25);
  const [undoing, setUndoing] = useState<string | null>(null);
  const query = useQuery({
    queryKey: [...customerMergeKey, 'merges', ...workspaceQueryScope(session), page, pageSize],
    queryFn: ({ signal }) => fetchCustomerMerges(page, pageSize, signal),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
  const undo = useMutation({
    meta: { toast: false },
    mutationFn: (merge: CustomerMerge) => undoCustomerMerge(merge.id),
    onSuccess: () => {
      toast.add({
        type: 'success',
        title: 'Merge undone',
        description: 'Both customers are back.',
      });
      void client.invalidateQueries();
    },
    onError: (error) => toast.add({ type: 'error', title: platformErrorText(error, errors) }),
    onSettled: () => setUndoing(null),
  });
  return (
    <SectionCard
      title="Merged customers"
      description="A merge can be undone for 30 days. Leads and bookings go back to the customer they came from."
      flush
    >
      {query.isPending ? (
        <Skeleton className="m-4 h-40" />
      ) : query.isError ? (
        <ErrorState
          title="Merges could not be loaded"
          description="Try again in a moment."
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : !query.data.records.length ? (
        <EmptyState bare title="No customers were merged yet" />
      ) : (
        <>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Kept</TableHead>
                  <TableHead>Merged into it</TableHead>
                  <TableHead>Reason</TableHead>
                  <TableHead>When</TableHead>
                  <TableHead className="text-right">Action</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {query.data.records.map((merge) => (
                  <TableRow key={merge.id}>
                    <TableCell className="font-medium">
                      <Link
                        className="hover:text-primary hover:underline"
                        href={customerDetailHref(role, merge.kept_id)}
                      >
                        {merge.kept_name}
                      </Link>
                    </TableCell>
                    <TableCell>
                      {merge.removed_name}
                      <p className="text-xs text-muted-foreground">{merge.removed_phone}</p>
                    </TableCell>
                    <TableCell className="max-w-72 whitespace-normal break-words">
                      {merge.reason}
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      {formatDateTime(merge.merged_at)}
                      <p className="text-xs text-muted-foreground">{merge.merged_by}</p>
                    </TableCell>
                    <TableCell className="text-right text-xs text-muted-foreground">
                      {merge.undone_at ? (
                        `Undone by ${merge.undone_by ?? 'an admin'}, ${formatDate(merge.undone_at)}`
                      ) : !merge.can_undo ? (
                        'Older than 30 days'
                      ) : undoing === merge.id ? (
                        <span className="inline-flex gap-2">
                          <Button
                            size="sm"
                            variant="destructive"
                            disabled={undo.isPending}
                            onClick={() => undo.mutate(merge)}
                          >
                            {undo.isPending ? 'Undoing…' : 'Yes, split them'}
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={undo.isPending}
                            onClick={() => setUndoing(null)}
                          >
                            Keep merged
                          </Button>
                        </span>
                      ) : (
                        <Button size="sm" variant="outline" onClick={() => setUndoing(merge.id)}>
                          Undo
                        </Button>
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
    </SectionCard>
  );
}
