'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { ErrorState } from '@/components/shared/page-states';
import { TablePagination } from '@/components/shared/table-pagination';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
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
import { cn } from '@/lib/utils';
import {
  decideMasterDataRequest,
  fetchMasterDataRequests,
  masterDataErrorText,
  masterDataKindLabels,
  type MasterDataRequestRow,
  type MasterDataStatus,
} from './master-data-requests-api';

const statusTabs: Array<{ value: MasterDataStatus; label: string }> = [
  { value: 'PENDING', label: 'Waiting' },
  { value: 'APPROVED', label: 'Added' },
  { value: 'REJECTED', label: 'Rejected' },
  { value: 'ALL', label: 'All' },
];

function details(row: MasterDataRequestRow) {
  if (row.kind === 'VEHICLE')
    return [row.vehicle_brand, row.vehicle_model, row.vehicle_variant, row.vehicle_color]
      .filter(Boolean)
      .join(' · ');
  if (row.kind === 'VARIANT') return row.model_name ? `Variant of ${row.model_name}` : 'Variant';
  if (row.kind === 'MODEL') return row.brand_name ? `${row.brand_name} model` : 'Model';
  if (row.kind === 'ACCESSORY')
    return [
      row.part_number,
      row.category?.replace('_', ' ').toLowerCase(),
      row.price && `₹${row.price}`,
    ]
      .filter(Boolean)
      .join(' · ');
  if (row.kind === 'CATEGORY') return 'Accessory category';
  return 'Colour';
}

/** Missing colours, models, variants and accessories people asked for; approve adds them. */
export function MasterDataRequestsPanel() {
  const client = useQueryClient();
  const [status, setStatus] = useState<MasterDataStatus>('PENDING');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [rejecting, setRejecting] = useState<MasterDataRequestRow | null>(null);
  const query = useQuery({
    queryKey: ['master-data-requests', status, page, pageSize],
    queryFn: ({ signal }) => fetchMasterDataRequests({ status, page, pageSize }, signal),
    placeholderData: keepPreviousData,
  });
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ['master-data-requests'] });
    void client.invalidateQueries({ queryKey: ['master-data'] });
    void client.invalidateQueries({ queryKey: ['vehicle-colour-options'] });
  };
  const approve = useMutation({
    mutationFn: (row: MasterDataRequestRow) =>
      decideMasterDataRequest({ id: row.id, version: row.version, decision: 'APPROVE' }),
    onSuccess: (_, row) => {
      toast.add({
        type: 'success',
        title: `${masterDataKindLabels[row.kind]} added: ${row.name}`,
        description: `${row.requested_by_name} is notified and can pick it now.`,
      });
      refresh();
    },
    onError: (error) => {
      toast.add({ type: 'error', title: 'Not added', description: masterDataErrorText(error) });
      refresh();
    },
  });
  if (query.isPending) return <Skeleton className="h-72 rounded-xl" />;
  if (query.isError || !query.data)
    return (
      <ErrorState
        title="Requests could not be loaded"
        reference="GDM-MASTER-DATA-REQUESTS"
        onRetry={() => void query.refetch()}
      />
    );
  const data = query.data;
  return (
    <div className="space-y-4">
      <UnderlineTabs
        ariaLabel="Request status"
        value={status}
        onValueChange={(next) => {
          setStatus(next);
          setPage(1);
        }}
        tabs={statusTabs.map((tab) => ({ ...tab, count: data.counts[tab.value] }))}
      />
      <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
        <CardContent className="p-0">
          {data.rows.length === 0 ? (
            <div className="m-4 rounded-md border border-dashed p-10 text-center text-sm text-muted-foreground">
              {status === 'PENDING'
                ? 'Nothing is waiting. When someone asks for a missing colour, model, variant or accessory, it shows here.'
                : 'No requests here.'}
            </div>
          ) : (
            <div className={cn('overflow-x-auto', query.isFetching && 'opacity-70')}>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="uppercase">Requested</TableHead>
                    <TableHead className="uppercase">Kind</TableHead>
                    <TableHead className="uppercase">Asked by</TableHead>
                    <TableHead className="uppercase">Why</TableHead>
                    <TableHead className="uppercase">Status</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.rows.map((row) => (
                    <TableRow key={row.id}>
                      <TableCell>
                        <span className="block font-medium text-heading">{row.name}</span>
                        <span className="text-xs text-muted-foreground">{details(row)}</span>
                      </TableCell>
                      <TableCell>
                        <Badge variant="outline">{masterDataKindLabels[row.kind]}</Badge>
                      </TableCell>
                      <TableCell className="text-xs">
                        <span className="block">{row.requested_by_name}</span>
                        <span className="text-muted-foreground">
                          {new Date(row.created_at).toLocaleString('en-IN', {
                            day: '2-digit',
                            month: 'short',
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </span>
                      </TableCell>
                      <TableCell className="max-w-72 text-xs text-muted-foreground">
                        {row.note ?? '—'}
                      </TableCell>
                      <TableCell>
                        {row.status === 'PENDING' ? (
                          <Badge variant="warning">Waiting</Badge>
                        ) : row.status === 'APPROVED' ? (
                          <div className="text-xs">
                            <Badge variant="success">Added</Badge>
                            <span className="mt-0.5 block text-muted-foreground">
                              by {row.decided_by_name ?? '—'}
                            </span>
                          </div>
                        ) : (
                          <div className="text-xs">
                            <Badge variant="secondary">Rejected</Badge>
                            <span
                              className="mt-0.5 block max-w-56 truncate text-muted-foreground"
                              title={row.decision_reason ?? ''}
                            >
                              {row.decision_reason}
                            </span>
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        {row.status === 'PENDING' && row.can_decide ? (
                          <div className="flex justify-end gap-1.5">
                            <Button
                              size="sm"
                              disabled={approve.isPending}
                              onClick={() => approve.mutate(row)}
                            >
                              Approve and add
                            </Button>
                            <Button size="sm" variant="outline" onClick={() => setRejecting(row)}>
                              Reject
                            </Button>
                          </div>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          <TablePagination
            page={page}
            pageSize={pageSize}
            total={data.total}
            hasNextPage={page * pageSize < data.total}
            onPageChange={setPage}
            onPageSizeChange={(size) => {
              setPageSize(size);
              setPage(1);
            }}
          />
        </CardContent>
      </Card>
      {rejecting ? (
        <RejectDialog
          row={rejecting}
          onClose={() => setRejecting(null)}
          onDone={() => {
            setRejecting(null);
            refresh();
          }}
        />
      ) : null}
    </div>
  );
}

function RejectDialog({
  row,
  onClose,
  onDone,
}: {
  row: MasterDataRequestRow;
  onClose: () => void;
  onDone: () => void;
}) {
  const [reason, setReason] = useState('');
  const mutation = useMutation({
    mutationFn: () =>
      decideMasterDataRequest({ id: row.id, version: row.version, decision: 'REJECT', reason }),
    onSuccess: () => {
      toast.add({
        type: 'success',
        title: 'Request rejected',
        description: `${row.requested_by_name} is told why.`,
      });
      onDone();
    },
  });
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Reject ${masterDataKindLabels[row.kind].toLowerCase()} "${row.name}"`}
      description={`${row.requested_by_name} gets a notification with your reason.`}
      size="md"
      submitLabel="Reject"
      pendingLabel="Rejecting…"
      destructive
      pending={mutation.isPending}
      submitDisabled={reason.trim().length < 5}
      error={mutation.error ? masterDataErrorText(mutation.error) : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        mutation.mutate();
      }}
    >
      <FormDialogSection title="Why not" columns={1}>
        <FormDialogField label="Reason" required hint="At least 5 characters">
          <Textarea
            rows={3}
            maxLength={500}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            placeholder="e.g. Same as Pristine White, pick that one"
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}
