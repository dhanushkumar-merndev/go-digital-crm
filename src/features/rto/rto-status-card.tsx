'use client';

import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, CircleAlert, Stamp, Upload } from 'lucide-react';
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
  fetchBookingRto,
  plateStageLabels,
  rcStageLabels,
  registrationTypeLabels,
  type BookingRto,
} from './rto-api';
import { useRtoDocumentUpload } from './rto-case-documents';
import { formatRegistration } from './rto-case-shared';

/**
 * The RTO status of a booking (or every booking of a customer) for Sales, Delivery and anyone else
 * who can see the booking: stage, the number or temporary registration, plate and RC, and the
 * papers still missing. The booking's Sales Consultant can upload a missing paper; only the RTO
 * desk can change the case itself. Renders nothing when there is no RTO case.
 */
export function RtoStatusCard({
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
    queryKey: ['booking-rto', ...workspaceQueryScope(session), bookingId ?? '', customerId ?? ''],
    queryFn: ({ signal }) => fetchBookingRto({ bookingId, customerId }, signal),
    enabled: Boolean(bookingId || customerId),
    staleTime: 60_000,
    retry: retryRpcRead,
  });
  if (query.isPending) return <Skeleton className={cn('h-24 rounded-xl', className)} />;
  // RTO status is extra context on these pages; a failed read hides the card rather than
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

function CaseCard({ row, organizationId }: { row: BookingRto; organizationId: string }) {
  const missing = row.documents.filter(
    (document) =>
      document.required && (document.status === 'MISSING' || document.status === 'REJECTED'),
  );
  const done = row.documents.filter(
    (document) => document.status === 'RECEIVED' || document.status === 'VERIFIED',
  ).length;
  const open = row.status === 'DOCUMENTS' || row.status === 'QUERY_RAISED';
  const registered = row.status === 'REGISTERED' || row.status === 'COMPLETED';
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Stamp className="size-4 text-slate-500" />
        <span className="font-semibold text-heading">RTO · {row.booking_number}</span>
        <Badge variant={caseStatusVariant[row.status]} className="rounded px-2 py-0 text-[11px]">
          {caseStatusLabels[row.status]}
        </Badge>
        {row.cleared ? (
          <Badge variant="success" className="rounded px-2 py-0 text-[11px]">
            <CheckCircle2 className="size-3" />
            Cleared for delivery
          </Badge>
        ) : row.status !== 'CANCELLED' ? (
          <Badge variant="warning" className="rounded px-2 py-0 text-[11px]">
            Not registered yet
          </Badge>
        ) : null}
      </div>
      <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-3">
        <Item
          label="Number"
          value={row.registration_number ? formatRegistration(row.registration_number) : '—'}
        />
        <Item label="Registration" value={registrationTypeLabels[row.registration_type]} />
        <Item label="RTO person" value={row.assigned_user_name ?? 'Not taken yet'} />
        {row.office ? <Item label="RTO office" value={row.office} /> : null}
        {row.application_number ? (
          <Item label="Vahan application" value={row.application_number} />
        ) : null}
        {row.tr_number ? (
          <Item
            label="Temporary registration"
            value={`${row.tr_number}${row.tr_valid_until ? ` · till ${shortDate(row.tr_valid_until)}` : ''}`}
          />
        ) : null}
        {registered && row.plate_stage ? (
          <Item label="Number plate" value={plateStageLabels[row.plate_stage] ?? row.plate_stage} />
        ) : null}
        {registered && row.rc_stage ? (
          <Item label="RC card" value={rcStageLabels[row.rc_stage] ?? row.rc_stage} />
        ) : null}
      </dl>
      {row.status === 'QUERY_RAISED' && row.query_reason ? (
        <p className="mt-3 flex gap-2 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-900">
          <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
          <span>The RTO asked: {row.query_reason}</span>
        </p>
      ) : null}
      {row.close_reason && row.status === 'CANCELLED' ? (
        <p className="mt-3 text-xs text-muted-foreground">Closed: {row.close_reason}</p>
      ) : null}
      {open && row.documents.length > 0 ? (
        <div className="mt-3 border-t border-slate-100 pt-3">
          <p className="text-xs text-muted-foreground">
            RTO papers {done}/{row.documents.length}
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
  row: BookingRto;
  document: BookingRto['documents'][number];
  organizationId: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const upload = useRtoDocumentUpload({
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
