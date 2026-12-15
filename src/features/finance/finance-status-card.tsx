'use client';

import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, CircleAlert, Landmark, Upload } from 'lucide-react';
import { useRef } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  caseStatusLabels,
  caseStatusVariant,
  fetchBookingFinance,
  rupees,
  type BookingFinance,
} from './finance-api';
import { useFinanceDocumentUpload } from './finance-case-documents';

/**
 * The Finance status of a booking (or every booking of a customer) for Sales and anyone else who
 * can see the booking: stage, lender, whether finance is cleared for delivery, and the documents
 * still missing. The booking's Sales Consultant can upload a missing document; only Finance can
 * change the case itself. Renders nothing when there is no finance case.
 */
export function FinanceStatusCard({
  bookingId,
  customerId,
  className,
}: {
  bookingId?: string;
  customerId?: string;
  className?: string;
}) {
  const session = useWorkspaceSession();
  const query = useQuery({
    queryKey: [
      'booking-finance',
      ...workspaceQueryScope(session),
      bookingId ?? '',
      customerId ?? '',
    ],
    queryFn: ({ signal }) => fetchBookingFinance({ bookingId, customerId }, signal),
    enabled: Boolean(bookingId || customerId),
    staleTime: 60_000,
    retry: retryRpcRead,
  });
  if (query.isPending) return <Skeleton className={cn('h-24 rounded-xl', className)} />;
  // Finance status is extra context on these pages; a failed read hides the card rather than
  // blocking the booking or Customer 360.
  if (query.isError || !query.data?.length) return null;
  return (
    <div className={cn('space-y-3', className)}>
      {query.data.map((row) => (
        <CaseCard key={row.id} row={row} organizationId={session?.organizationId ?? ''} />
      ))}
    </div>
  );
}

function CaseCard({ row, organizationId }: { row: BookingFinance; organizationId: string }) {
  const missing = row.documents.filter(
    (document) =>
      document.required && (document.status === 'MISSING' || document.status === 'REJECTED'),
  );
  const done = row.documents.filter(
    (document) => document.status === 'RECEIVED' || document.status === 'VERIFIED',
  ).length;
  const open = !['DISBURSED', 'REJECTED', 'CANCELLED'].includes(row.status);
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Landmark className="size-4 text-slate-500" />
        <span className="font-semibold text-heading">Finance · {row.booking_number}</span>
        <Badge variant={caseStatusVariant[row.status]} className="rounded px-2 py-0 text-[11px]">
          {caseStatusLabels[row.status]}
        </Badge>
        {row.finance_cleared ? (
          <Badge variant="success" className="rounded px-2 py-0 text-[11px]">
            <CheckCircle2 className="size-3" />
            Cleared for delivery
          </Badge>
        ) : open ? (
          <Badge variant="secondary" className="rounded px-2 py-0 text-[11px]">
            Not cleared yet
          </Badge>
        ) : null}
      </div>
      <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-3">
        <Item label="Lender" value={row.chosen_lender ?? row.lenders ?? 'Not applied yet'} />
        <Item label="Loan" value={row.loan_amount === null ? '—' : rupees(row.loan_amount)} />
        <Item
          label="EMI"
          value={
            row.emi === null
              ? '—'
              : `${rupees(row.emi)}${row.tenure_months ? ` × ${row.tenure_months} mo` : ''}`
          }
        />
        <Item
          label="Finance person"
          value={row.assigned_user_name ?? 'Not taken yet'}
          className="col-span-2"
        />
        {row.do_number ? <Item label="DO number" value={row.do_number} /> : null}
        {row.disbursed_amount !== null ? (
          <Item label="Disbursed" value={rupees(row.disbursed_amount)} />
        ) : null}
      </dl>
      {row.open_query ? (
        <p className="mt-3 flex gap-2 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-800">
          <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
          <span>
            <span className="font-medium">The lender asked: </span>
            {row.open_query}
          </span>
        </p>
      ) : null}
      {row.close_reason && !open ? (
        <p className="mt-3 text-xs text-muted-foreground">Closed: {row.close_reason}</p>
      ) : null}
      {open && row.documents.length > 0 ? (
        <div className="mt-3 border-t border-slate-100 pt-3">
          <p className="text-xs text-muted-foreground">
            Documents {done}/{row.documents.length}
            {missing.length ? ` · ${missing.length} still needed` : ' · all needed papers are in'}
          </p>
          {missing.length ? (
            <ul className="mt-2 space-y-1.5">
              {missing.map((document) => (
                <MissingDocument
                  key={document.id}
                  row={row}
                  document={document}
                  organizationId={organizationId}
                />
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function MissingDocument({
  row,
  document,
  organizationId,
}: {
  row: BookingFinance;
  document: BookingFinance['documents'][number];
  organizationId: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const upload = useFinanceDocumentUpload({
    organizationId,
    caseId: row.id,
    branchId: row.branch_id,
  });
  return (
    <li className="flex items-center gap-2 text-xs">
      <span className="flex-1 text-heading">
        {document.document_type}
        {document.applicant_role === 'CO_APPLICANT' ? (
          <span className="text-muted-foreground"> · co-applicant</span>
        ) : null}
        {document.status === 'REJECTED' ? (
          <span className="block text-rose-700">
            Rejected{document.reject_reason ? `: ${document.reject_reason}` : ''}
          </span>
        ) : null}
      </span>
      {row.can_upload && organizationId ? (
        <>
          <input
            ref={input}
            type="file"
            accept="image/*,application/pdf"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) upload.mutate({ document, file });
            }}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7"
            disabled={upload.isPending}
            onClick={() => input.current?.click()}
          >
            <Upload className="size-3.5" />
            {upload.isPending ? 'Uploading…' : 'Upload'}
          </Button>
        </>
      ) : null}
    </li>
  );
}

function Item({ label, value, className }: { label: string; value: string; className?: string }) {
  return (
    <div className={cn('min-w-0', className)}>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="truncate font-medium text-heading">{value}</dd>
    </div>
  );
}
