'use client';

import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, CircleAlert, ShieldCheck, Upload } from 'lucide-react';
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
  fetchBookingInsurance,
  rupees,
  type BookingInsurance,
} from './insurance-api';
import { useInsuranceDocumentUpload } from './insurance-case-documents';

/**
 * The Insurance status of a booking (or every booking of a customer) for Sales, RTO, Delivery and
 * anyone else who can see the booking: stage, insurer, whether the car is insured, and the KYC
 * documents still missing. The booking's Sales Consultant can upload a missing document; only the
 * Insurance desk can change the case itself. Renders nothing when there is no insurance case.
 */
export function InsuranceStatusCard({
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
      'booking-insurance',
      ...workspaceQueryScope(session),
      bookingId ?? '',
      customerId ?? '',
    ],
    queryFn: ({ signal }) => fetchBookingInsurance({ bookingId, customerId }, signal),
    enabled: Boolean(bookingId || customerId),
    staleTime: 60_000,
    retry: retryRpcRead,
  });
  if (query.isPending) return <Skeleton className={cn('h-24 rounded-xl', className)} />;
  // Insurance status is extra context on these pages; a failed read hides the card rather than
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

function CaseCard({ row, organizationId }: { row: BookingInsurance; organizationId: string }) {
  const missing = row.documents.filter(
    (document) =>
      document.required && (document.status === 'MISSING' || document.status === 'REJECTED'),
  );
  const done = row.documents.filter(
    (document) => document.status === 'RECEIVED' || document.status === 'VERIFIED',
  ).length;
  const open = row.status !== 'CANCELLED' && !row.insured;
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <ShieldCheck className="size-4 text-slate-500" />
        <span className="font-semibold text-heading">Insurance · {row.booking_number}</span>
        <Badge variant={caseStatusVariant[row.status]} className="rounded px-2 py-0 text-[11px]">
          {caseStatusLabels[row.status]}
        </Badge>
        {row.insured ? (
          <Badge variant="success" className="rounded px-2 py-0 text-[11px]">
            <CheckCircle2 className="size-3" />
            Insured
          </Badge>
        ) : row.status !== 'CANCELLED' ? (
          <Badge variant="warning" className="rounded px-2 py-0 text-[11px]">
            Not insured yet
          </Badge>
        ) : null}
        {row.own_policy ? (
          <Badge variant="teal" className="rounded px-2 py-0 text-[11px]">
            Customer&apos;s own policy
          </Badge>
        ) : null}
      </div>
      <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-3">
        <Item
          label="Insurer"
          value={
            row.insurer ??
            (row.quotes > 0
              ? `${row.quotes} ${row.quotes === 1 ? 'quote' : 'quotes'}`
              : 'No quote yet')
          }
        />
        <Item label="Premium" value={row.premium === null ? '—' : rupees(row.premium)} />
        <Item label="Insurance person" value={row.assigned_user_name ?? 'Not taken yet'} />
        {row.policy_number ? <Item label="Policy no." value={row.policy_number} /> : null}
        {row.od_end ? <Item label="Own damage till" value={shortDate(row.od_end)} /> : null}
        {row.tp_end ? <Item label="Third-party till" value={shortDate(row.tp_end)} /> : null}
      </dl>
      {row.loan_bank_pending ? (
        <p className="mt-3 flex gap-2 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-900">
          <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
          <span>
            The loan bank is not on the policy yet. The Insurance desk is getting it added.
          </span>
        </p>
      ) : null}
      {row.close_reason && row.status === 'CANCELLED' ? (
        <p className="mt-3 text-xs text-muted-foreground">Closed: {row.close_reason}</p>
      ) : null}
      {open && row.documents.length > 0 ? (
        <div className="mt-3 border-t border-slate-100 pt-3">
          <p className="text-xs text-muted-foreground">
            KYC documents {done}/{row.documents.length}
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

function shortDate(value: string) {
  return new Date(`${value}T00:00:00`).toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

function MissingDocument({
  row,
  document,
  organizationId,
}: {
  row: BookingInsurance;
  document: BookingInsurance['documents'][number];
  organizationId: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const upload = useInsuranceDocumentUpload({
    organizationId,
    caseId: row.id,
    branchId: row.branch_id,
  });
  return (
    <li className="flex items-center gap-2 text-xs">
      <span className="flex-1 text-heading">
        {document.document_type}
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
