'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import {
  Building2,
  CheckCircle2,
  Clock3,
  Download,
  ExternalLink,
  FileCheck2,
  FileWarning,
  ShieldCheck,
  UserRound,
} from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { StatusBadge } from '@/components/shared/status-badge';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast';
import { cn } from '@/lib/utils';
import {
  createOnboardingDocumentDownload,
  fetchOnboardingReviewDetail,
  type OnboardingData,
  type OnboardingReviewRow,
} from './onboarding-review-api';

const dateTimeFormat = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
});

export function formatReviewDate(value: string | null | undefined) {
  return value ? dateTimeFormat.format(new Date(value)) : '—';
}

export function waitingHours(since: string, now = Date.now()) {
  return Math.max(0, Math.floor((now - new Date(since).getTime()) / 3_600_000));
}

/** "3 h", "2 d": how long a submission has waited. */
export function waitingFor(since: string, now = Date.now()) {
  const hours = waitingHours(since, now);
  return hours < 48 ? `${hours} h` : `${Math.floor(hours / 24)} d`;
}

function fileSize(bytes: number | null) {
  if (!bytes) return '';
  return bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatAddress(data: OnboardingData) {
  const value = data.registered_address;
  if (!value) return '—';
  if (typeof value === 'string') return value;
  return (
    [value.line1, value.line2, value.city, value.state, value.pin, value.country]
      .filter(Boolean)
      .join(', ') || '—'
  );
}

function PeekRow({
  icon: Icon,
  label,
  children,
}: {
  icon: typeof Building2;
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="flex gap-3 border-b border-slate-100 py-3 last:border-0">
      <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <p className="text-[11px] font-medium text-muted-foreground">{label}</p>
        <div className="mt-0.5 text-xs text-heading-soft">{children}</div>
      </div>
    </div>
  );
}

/** Right-side quick peek when clicking an onboarding review row. */
export function OnboardingPeekSheet({
  record,
  onOpenChange,
}: {
  record: OnboardingReviewRow | null;
  onOpenChange: (open: boolean) => void;
}) {
  const detailQuery = useQuery({
    queryKey: ['platform-onboarding-review-detail', record?.id ?? 'none'],
    queryFn: ({ signal }) => fetchOnboardingReviewDetail(record!.id, signal),
    enabled: Boolean(record),
  });
  const download = useMutation({
    mutationFn: createOnboardingDocumentDownload,
    onSuccess: (result) => window.open(result.download_url, '_blank', 'noopener,noreferrer'),
    onError: () =>
      toast.add({
        type: 'error',
        title: 'The document link could not be created',
        description: 'Try again. Links are private and expire after a few minutes.',
      }),
  });

  const detail = detailQuery.data;
  const data = detail?.submission.data;
  const legacyManufacturers = Array.isArray(data?.manufacturer_names)
    ? data.manufacturer_names.join(', ')
    : data?.manufacturer_names;
  const oem = data?.dealer?.oem ?? data?.oem ?? legacyManufacturers;
  const dealerCode =
    data?.dealer?.dealer_code ?? data?.dealer_code ?? data?.dealership_license_number;
  const hoursWaiting = record?.status === 'SUBMITTED' ? waitingHours(record.submitted_at) : 0;

  return (
    <Sheet open={Boolean(record)} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="flex h-full w-full flex-col bg-white p-0 sm:max-w-lg">
        {record ? (
          <>
            <SheetHeader className="border-b border-slate-100 px-6 py-4">
              <SheetTitle className="truncate text-base text-heading">
                {record.organization_name}
              </SheetTitle>
              <SheetDescription className="flex flex-wrap items-center gap-1.5 pt-1 text-xs">
                <StatusBadge value={record.status} />
                <Badge variant="outline" className="font-mono text-[10px]">
                  v{record.version}
                </Badge>
                <span className="truncate text-[11px] text-muted-foreground">
                  {record.legal_name} · <span className="font-mono">{record.gst_number}</span>
                </span>
              </SheetDescription>
            </SheetHeader>

            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-4">
              {record.status === 'SUBMITTED' ? (
                <div
                  className={cn(
                    'rounded-xl border p-3.5 text-xs',
                    record.missing_items.length > 0 || hoursWaiting >= 48
                      ? 'border-amber-200 bg-amber-50/70 text-amber-900'
                      : 'border-blue-200 bg-blue-50/60 text-blue-950',
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <p className="font-semibold">
                      {record.missing_items.length > 0
                        ? `${record.missing_items.length} required item${record.missing_items.length === 1 ? '' : 's'} missing`
                        : 'Ready for review'}
                    </p>
                    <span className="inline-flex items-center gap-1 text-[11px] font-semibold tabular-nums">
                      <Clock3 className="size-3.5" />
                      Waiting {waitingFor(record.submitted_at)}
                    </span>
                  </div>
                  {record.missing_items.length > 0 ? (
                    <p className="mt-1 text-[11px]">Missing: {record.missing_items.join(', ')}</p>
                  ) : (
                    <p className="mt-1 text-[11px] text-muted-foreground">
                      Submitted {formatReviewDate(record.submitted_at)}. Verify documents before
                      activating the dealership.
                    </p>
                  )}
                </div>
              ) : (
                <div className="rounded-xl border border-slate-200/80 bg-slate-50/70 p-3.5 text-xs text-heading-soft">
                  <p className="font-semibold text-heading">
                    {record.reviewer
                      ? `Reviewed by ${record.reviewer} · ${formatReviewDate(record.reviewed_at)}`
                      : `Decision recorded · ${formatReviewDate(record.reviewed_at)}`}
                  </p>
                  <p className="mt-1 text-[11px] text-muted-foreground">
                    {record.review_note ?? 'No decision note recorded.'}
                  </p>
                </div>
              )}

              <div className="rounded-xl border border-slate-200/80 bg-slate-50/40 px-4">
                <PeekRow icon={UserRound} label="Business Owner">
                  {record.owner ? (
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="font-semibold text-heading">{record.owner.full_name}</p>
                        <p className="truncate text-[11px] text-muted-foreground">
                          {record.owner.email}
                          {detail?.organization?.owner?.phone
                            ? ` · ${detail.organization.owner.phone}`
                            : ''}
                        </p>
                      </div>
                      {detail?.organization?.owner ? (
                        <Badge
                          variant={detail.organization.owner.mfa_enrolled ? 'success' : 'warning'}
                          className="shrink-0 gap-1 text-[10px]"
                        >
                          <ShieldCheck className="size-3" />
                          {detail.organization.owner.mfa_enrolled ? 'MFA active' : 'MFA missing'}
                        </Badge>
                      ) : null}
                    </div>
                  ) : (
                    'Not assigned'
                  )}
                </PeekRow>

                {detailQuery.isPending ? (
                  <div className="space-y-3 py-3">
                    <Skeleton className="h-4 w-40" />
                    <Skeleton className="h-3 w-full" />
                    <Skeleton className="h-4 w-32" />
                    <Skeleton className="h-14 w-full rounded-lg" />
                  </div>
                ) : detailQuery.isError ? (
                  <div className="flex items-center justify-between gap-2 py-3 text-[11px] text-muted-foreground">
                    <span>Could not load full submission details.</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 text-[11px]"
                      onClick={() => void detailQuery.refetch()}
                    >
                      Retry
                    </Button>
                  </div>
                ) : detail && data ? (
                  <>
                    <PeekRow icon={Building2} label="Company & dealership">
                      <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-[11px]">
                        <div>
                          <span className="text-muted-foreground">PAN: </span>
                          <span className="font-mono font-medium text-heading">
                            {data.pan || '—'}
                          </span>
                        </div>
                        <div>
                          <span className="text-muted-foreground">OEM: </span>
                          <span className="font-medium text-heading">{oem || '—'}</span>
                        </div>
                        <div>
                          <span className="text-muted-foreground">Dealer code: </span>
                          <span className="font-medium text-heading">{dealerCode || '—'}</span>
                        </div>
                        <div>
                          <span className="text-muted-foreground">Branches: </span>
                          <span className="font-medium text-heading">
                            {data.dealer?.branch_count ?? data.branch_count ?? '—'}
                          </span>
                        </div>
                      </div>
                      <p className="mt-1.5 text-[11px] text-muted-foreground">
                        {formatAddress(data)}
                      </p>
                    </PeekRow>

                    <PeekRow icon={FileCheck2} label={`Documents (${detail.documents.length})`}>
                      {detail.documents.length ? (
                        <ul className="mt-1 space-y-2">
                          {detail.documents.map((doc) => (
                            <li
                              key={doc.document_type}
                              className="flex items-center justify-between gap-2 rounded-lg border border-slate-200/80 bg-white px-2.5 py-2"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="truncate font-medium text-heading">
                                    {doc.label}
                                  </span>
                                  {!doc.object_file_id ? (
                                    <Badge variant="destructive" className="text-[10px]">
                                      Missing
                                    </Badge>
                                  ) : doc.review_status ? (
                                    <StatusBadge
                                      value={
                                        doc.review_status === 'UPLOADED'
                                          ? 'PENDING'
                                          : doc.review_status
                                      }
                                    />
                                  ) : null}
                                </div>
                                {doc.object_file_id ? (
                                  <p className="mt-0.5 truncate text-[10px] text-muted-foreground">
                                    {doc.file_name ?? 'Uploaded file'}
                                    {doc.size_bytes ? ` · ${fileSize(doc.size_bytes)}` : ''}
                                  </p>
                                ) : null}
                              </div>
                              {doc.object_file_id ? (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className="h-7 shrink-0 px-2 text-[11px]"
                                  disabled={download.isPending}
                                  onClick={() => download.mutate(doc.object_file_id as string)}
                                >
                                  <Download className="size-3" />
                                  Open
                                </Button>
                              ) : null}
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="text-[11px] text-muted-foreground">
                          No documents attached to this version.
                        </p>
                      )}
                    </PeekRow>

                    {detail.versions.length > 1 ? (
                      <PeekRow icon={FileWarning} label={`Versions (${detail.versions.length})`}>
                        <div className="flex flex-wrap gap-1.5 pt-0.5">
                          {detail.versions.map((ver) => (
                            <Link
                              key={ver.id}
                              href={`/super-admin/onboarding-reviews/${ver.id}`}
                              className={cn(
                                'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] transition-colors',
                                ver.id === record.id
                                  ? 'border-blue-200 bg-blue-50 font-semibold text-blue-700'
                                  : 'border-slate-200 bg-white text-heading-soft hover:border-blue-200 hover:text-blue-700',
                              )}
                            >
                              v{ver.version} · {ver.status.replaceAll('_', ' ').toLowerCase()}
                            </Link>
                          ))}
                        </div>
                      </PeekRow>
                    ) : null}
                  </>
                ) : null}
              </div>
            </div>

            <SheetFooter className="items-center border-t border-slate-100 bg-slate-50/60 px-6 py-3.5 sm:justify-between">
              <div className="flex flex-wrap items-center gap-2">
                <Button asChild size="sm">
                  <Link href={`/super-admin/onboarding-reviews/${record.id}`}>
                    {record.status === 'SUBMITTED' ? (
                      <>
                        <CheckCircle2 className="size-3.5" />
                        Review submission
                      </>
                    ) : (
                      <>
                        Open submission
                        <ExternalLink className="size-3.5" />
                      </>
                    )}
                  </Link>
                </Button>
                <Button asChild size="sm" variant="outline" className="bg-white">
                  <Link href={`/super-admin/dealerships/${record.organization_id}`}>
                    Dealership
                  </Link>
                </Button>
                {record.owner ? (
                  <Button asChild size="sm" variant="outline" className="bg-white">
                    <Link href={`/super-admin/business-owners/${record.owner.id}`}>Owner</Link>
                  </Button>
                ) : null}
              </div>
            </SheetFooter>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

function csvCell(value: unknown) {
  const text = value === null || value === undefined ? '' : String(value);
  const safe = /^[=+\-@]/.test(text) ? `'${text}` : text;
  return /[",\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/** Downloads the current onboarding review rows as a formula-safe CSV file. */
export function downloadOnboardingReviewsCsv(rows: OnboardingReviewRow[]) {
  const header = [
    'Dealership',
    'Legal name',
    'GSTIN',
    'Version',
    'Status',
    'Owner',
    'Owner email',
    'Documents',
    'Missing items',
    'Submitted at',
    'Reviewer',
    'Reviewed at',
    'Review note',
  ];
  const lines = rows.map((row) =>
    [
      row.organization_name,
      row.legal_name,
      row.gst_number,
      `v${row.version}`,
      row.status,
      row.owner?.full_name,
      row.owner?.email,
      row.document_count,
      row.missing_items.join('; '),
      row.submitted_at,
      row.reviewer,
      row.reviewed_at,
      row.review_note,
    ]
      .map(csvCell)
      .join(','),
  );
  const csv = [header.map(csvCell).join(','), ...lines].join('\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `onboarding-reviews-${new Date().toISOString().slice(0, 10)}.csv`;
  anchor.click();
  URL.revokeObjectURL(url);
}
