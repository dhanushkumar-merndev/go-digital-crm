'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  Building2,
  CheckCheck,
  CheckCircle2,
  Download,
  FileWarning,
  ShieldCheck,
  UserRound,
  XCircle,
} from 'lucide-react';
import Link from 'next/link';
import { useState, type ReactNode } from 'react';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { StatusBadge } from '@/components/shared/status-badge';
import { DealershipDetailSkeleton } from '@/components/skeletons';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { toast } from '@/components/ui/toast';
import {
  createOnboardingDocumentDownload,
  fetchOnboardingReviewDetail,
  onboardingReviewErrorMessages,
  reviewTenantOnboarding,
  type DocumentReview,
  type OnboardingData,
  type OnboardingDecision,
  type OnboardingReviewDetail,
} from './onboarding-review-api';
import { platformErrorText, ReasonDialog } from './reason-dialog';

const dateTime = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
const when = (value: string | null | undefined) => (value ? dateTime.format(new Date(value)) : '—');
const show = (value: unknown) =>
  value === null || value === undefined || value === '' ? '—' : String(value);

function fileSize(bytes: number | null) {
  if (!bytes) return '';
  return bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="break-words text-sm font-medium">{children}</dd>
    </div>
  );
}

function address(data: OnboardingData) {
  const value = data.registered_address;
  if (!value) return '—';
  if (typeof value === 'string') return value;
  return (
    [value.line1, value.line2, value.city, value.state, value.pin, value.country]
      .filter(Boolean)
      .join(', ') || '—'
  );
}

const decisionCopy: Record<
  OnboardingDecision,
  { title: string; confirm: string; description: string; minReason: number }
> = {
  APPROVE: {
    title: 'Approve and activate',
    confirm: 'Approve dealership',
    description:
      'The dealership becomes ACTIVE, every document is marked accepted, and the owner is emailed that they can sign in and create their first Client Admin.',
    minReason: 5,
  },
  REQUEST_CHANGES: {
    title: 'Request changes',
    confirm: 'Send back to owner',
    description:
      'The owner can edit and resubmit. Documents you accepted stay accepted; the ones you flagged and your reason are listed in their email.',
    minReason: 10,
  },
  REJECT: {
    title: 'Reject onboarding',
    confirm: 'Reject',
    description:
      'Access stays closed. The data is kept, and the tenant can be reopened later from Dealerships.',
    minReason: 10,
  },
};

type DocumentState = Record<string, { status: DocumentReview['status'] | null; note: string }>;

function initialDocumentState(detail: OnboardingReviewDetail): DocumentState {
  return Object.fromEntries(
    detail.documents
      .filter((document) => document.object_file_id)
      .map((document) => [
        document.document_type,
        {
          status:
            document.review_status === 'ACCEPTED'
              ? ('ACCEPTED' as const)
              : document.review_status === 'CHANGES_REQUIRED' && document.unchanged_from_previous
                ? ('CHANGES_REQUIRED' as const)
                : null,
          note: document.review_note ?? '',
        },
      ]),
  );
}

export function OnboardingReviewDetailWorkspace({ submissionId }: { submissionId: string }) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['platform-onboarding-review-detail', submissionId],
    queryFn: ({ signal }) => fetchOnboardingReviewDetail(submissionId, signal),
  });
  const [documentState, setDocumentState] = useState<DocumentState | null>(null);
  const [decision, setDecision] = useState<OnboardingDecision | null>(null);
  const [decisionError, setDecisionError] = useState<string | null>(null);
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

  if (query.isPending) return <DealershipDetailSkeleton />;
  if (query.isError || !query.data)
    return (
      <PageShell>
        <ErrorState
          title="This submission is unavailable"
          description="It may not exist, or you need to sign in again."
          onRetry={() => void query.refetch()}
          action={
            <Button asChild size="sm" variant="ghost">
              <Link href="/super-admin/onboarding-reviews">Back to Onboarding Reviews</Link>
            </Button>
          }
        />
      </PageShell>
    );

  const detail = query.data;
  const { submission, organization } = detail;
  const data = submission.data;
  const reviewable = submission.status === 'SUBMITTED';
  const documents = documentState ?? initialDocumentState(detail);
  const flagged = Object.values(documents).filter((entry) => entry.status === 'CHANGES_REQUIRED');
  const acceptedCount = Object.values(documents).filter(
    (entry) => entry.status === 'ACCEPTED',
  ).length;
  const uploadedTypes = detail.documents
    .filter((document) => document.object_file_id)
    .map((document) => document.document_type);
  const unreviewedCount = uploadedTypes.filter((type) => !documents[type]?.status).length;
  const setDocument = (type: string, next: Partial<DocumentState[string]>) =>
    setDocumentState({ ...documents, [type]: { ...documents[type], ...next } });
  const acceptRemaining = () => {
    const nextState: DocumentState = { ...documents };
    for (const type of uploadedTypes) {
      if (!nextState[type]?.status) {
        nextState[type] = { status: 'ACCEPTED', note: nextState[type]?.note ?? '' };
      }
    }
    setDocumentState(nextState);
  };
  const legacyManufacturers = Array.isArray(data.manufacturer_names)
    ? data.manufacturer_names.join(', ')
    : data.manufacturer_names;

  const submitDecision = async (reason: string) => {
    if (!decision) return;
    try {
      const result = await reviewTenantOnboarding({
        submissionId: submission.id,
        decision,
        note: reason,
        documents: Object.entries(documents)
          .filter(([, entry]) => entry.status)
          .map(([document_type, entry]) => ({
            document_type,
            status: entry.status as DocumentReview['status'],
            note: entry.status === 'CHANGES_REQUIRED' ? entry.note : undefined,
          })),
      });
      toast.add({
        type: result.email_status === 'SENT' ? 'success' : 'warning',
        title: decisionCopy[decision].confirm + ' — saved',
        description:
          result.email_status === 'SENT'
            ? 'The owner has been emailed.'
            : 'The decision is saved, but the owner email did not go out. Tell them directly.',
      });
      setDecision(null);
      setDecisionError(null);
      setDocumentState(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['platform-onboarding-review-detail'] }),
        queryClient.invalidateQueries({ queryKey: ['platform-onboarding-reviews'] }),
        queryClient.invalidateQueries({ queryKey: ['platform-dealerships'] }),
      ]);
    } catch (error) {
      setDecisionError(platformErrorText(error, onboardingReviewErrorMessages));
    }
  };

  return (
    <PageShell>
      <PageHeader
        title={submission.organization_name}
        description={`Onboarding version ${submission.version} · submitted ${when(submission.submitted_at)}${
          submission.submitted_by ? ` by ${submission.submitted_by}` : ''
        }`}
        meta={
          <div className="flex flex-wrap items-center gap-1.5">
            <StatusBadge value={submission.status} />
            <Badge variant="outline" className="font-mono text-[11px]">
              v{submission.version}
            </Badge>
            {detail.missing_items.length ? (
              <Badge variant="warning">{detail.missing_items.length} missing</Badge>
            ) : (
              <Badge variant="success">Complete</Badge>
            )}
            {organization?.owner ? (
              <Badge
                variant={organization.owner.mfa_enrolled ? 'success' : 'warning'}
                className="gap-1"
              >
                <ShieldCheck className="size-3" />
                {organization.owner.mfa_enrolled ? 'Owner MFA active' : 'Owner MFA missing'}
              </Badge>
            ) : null}
          </div>
        }
        actions={
          <div className="flex flex-wrap gap-2">
            <Button asChild variant="ghost">
              <Link href="/super-admin/onboarding-reviews">
                <ArrowLeft className="size-4" />
                Reviews
              </Link>
            </Button>
            {organization ? (
              <Button asChild variant="outline">
                <Link href={`/super-admin/dealerships/${organization.id}`}>
                  <Building2 className="size-4" />
                  Dealership
                </Link>
              </Button>
            ) : null}
            {organization?.owner ? (
              <Button asChild variant="outline">
                <Link href={`/super-admin/business-owners/${organization.owner.id}`}>
                  <UserRound className="size-4" />
                  Owner
                </Link>
              </Button>
            ) : null}
          </div>
        }
      />

      {detail.missing_items.length ? (
        <Alert className="border-amber-200 bg-amber-50 text-amber-900">
          <FileWarning className="size-4" />
          <AlertTitle>This submission is missing required items</AlertTitle>
          <AlertDescription>
            {detail.missing_items.join(', ')}. Required items may have changed since it was
            submitted; request changes if they matter.
          </AlertDescription>
        </Alert>
      ) : null}

      {!reviewable && submission.review_note ? (
        <Alert>
          <AlertTitle>
            Reviewed {when(submission.reviewed_at)}
            {submission.reviewed_by ? ` by ${submission.reviewed_by}` : ''}
          </AlertTitle>
          <AlertDescription>{submission.review_note}</AlertDescription>
        </Alert>
      ) : null}

      <div className="grid gap-5 lg:grid-cols-2">
        <SectionCard title="Company">
          <dl className="grid grid-cols-2 gap-4">
            <Fact label="Display name">{submission.organization_name}</Fact>
            <Fact label="Legal name">{submission.legal_name}</Fact>
            <Fact label="GSTIN">
              <span className="font-mono">{submission.gst_number}</span>
            </Fact>
            <Fact label="PAN">
              <span className="font-mono">{show(data.pan)}</span>
            </Fact>
            <Fact label="Business type">{show(data.business_type)}</Fact>
            <Fact label="Website">{show(data.website)}</Fact>
            <Fact label="Primary email">{show(data.primary_email ?? data.contact_email)}</Fact>
            <Fact label="Primary phone">{show(data.primary_phone ?? data.contact_phone)}</Fact>
            <div className="col-span-2">
              <Fact label="Registered address">{address(data)}</Fact>
            </div>
          </dl>
        </SectionCard>
        <SectionCard title="Owner and authorised contact">
          <dl className="grid grid-cols-2 gap-4">
            <Fact label="Business Owner">{show(organization?.owner?.full_name)}</Fact>
            <Fact label="Owner email">{show(organization?.owner?.email)}</Fact>
            <Fact label="Owner phone">{show(organization?.owner?.phone)}</Fact>
            <Fact label="Owner's authenticator code">
              {organization?.owner?.mfa_enrolled ? (
                <Badge variant="success">Enrolled</Badge>
              ) : (
                <Badge variant="warning">Not enrolled</Badge>
              )}
            </Fact>
            <Fact label="Authorised contact">{show(data.authorized_contact?.name)}</Fact>
            <Fact label="Designation">{show(data.authorized_contact?.designation)}</Fact>
            <Fact label="Contact email">{show(data.authorized_contact?.email)}</Fact>
            <Fact label="Contact phone">{show(data.authorized_contact?.phone)}</Fact>
          </dl>
        </SectionCard>
        <SectionCard title="Dealership">
          <dl className="grid grid-cols-2 gap-4">
            <Fact label="OEM / brand">
              {show(data.dealer?.oem ?? data.oem ?? legacyManufacturers)}
            </Fact>
            <Fact label="Dealer code">
              {show(data.dealer?.dealer_code ?? data.dealer_code ?? data.dealership_license_number)}
            </Fact>
            <Fact label="Branches">{show(data.dealer?.branch_count ?? data.branch_count)}</Fact>
            <Fact label="Main showroom">
              {show(data.dealer?.main_showroom ?? data.main_showroom)}
            </Fact>
            <div className="col-span-2">
              <Fact label="Operating notes">{show(data.dealer?.operating_notes)}</Fact>
            </div>
          </dl>
        </SectionCard>
        <SectionCard title="Billing">
          <dl className="grid grid-cols-2 gap-4">
            <Fact label="Billing contact">{show(data.billing?.contact_name)}</Fact>
            <Fact label="Billing email">{show(data.billing?.email)}</Fact>
            <div className="col-span-2">
              <Fact label="Billing address">
                {data.billing?.same_as_registered
                  ? 'Same as registered address'
                  : show(data.billing?.address)}
              </Fact>
            </div>
            <Fact label="Plan">{show(organization?.plan)}</Fact>
            <Fact label="Dealership status">
              {organization ? <StatusBadge value={organization.status} /> : '—'}
            </Fact>
          </dl>
        </SectionCard>
      </div>

      <SectionCard
        title="Documents"
        description={
          reviewable
            ? 'Open each file, then accept it or say what needs changing. Unchanged files that were accepted before stay accepted.'
            : 'Private files; each link works for a few minutes.'
        }
        action={
          reviewable && unreviewedCount > 0 ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-8 gap-1.5 bg-white text-xs"
              onClick={acceptRemaining}
            >
              <CheckCheck className="size-3.5" />
              Accept unmarked ({unreviewedCount})
            </Button>
          ) : null
        }
        flush
      >
        {detail.documents.length ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Document</TableHead>
                <TableHead>File</TableHead>
                <TableHead>Status</TableHead>
                {reviewable ? <TableHead>Your review</TableHead> : <TableHead>Note</TableHead>}
                <TableHead className="text-right">
                  <span className="sr-only">Open</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {detail.documents.map((document) => {
                const entry = documents[document.document_type];
                return (
                  <TableRow key={document.document_type}>
                    <TableCell>
                      <p className="font-medium">{document.label}</p>
                      <p className="text-xs text-muted-foreground">
                        {document.required ? 'Required' : 'Optional'}
                        {document.unchanged_from_previous ? ' · unchanged since last version' : ''}
                      </p>
                    </TableCell>
                    <TableCell className="text-xs">
                      {document.object_file_id ? (
                        <>
                          <p className="max-w-56 truncate">
                            {document.file_name ?? 'Uploaded file'}
                          </p>
                          <p className="text-muted-foreground">
                            {fileSize(document.size_bytes)} · {when(document.uploaded_at)}
                          </p>
                        </>
                      ) : (
                        <Badge variant="destructive">Missing</Badge>
                      )}
                    </TableCell>
                    <TableCell>
                      {document.review_status ? (
                        <StatusBadge
                          value={
                            document.review_status === 'UPLOADED'
                              ? 'PENDING'
                              : document.review_status
                          }
                        />
                      ) : (
                        '—'
                      )}
                    </TableCell>
                    <TableCell className="min-w-64">
                      {reviewable && entry ? (
                        <div className="grid gap-2">
                          <div className="flex gap-1.5">
                            <Button
                              type="button"
                              size="sm"
                              variant={entry.status === 'ACCEPTED' ? 'default' : 'outline'}
                              onClick={() =>
                                setDocument(document.document_type, { status: 'ACCEPTED' })
                              }
                            >
                              <CheckCircle2 className="size-4" />
                              Accept
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant={
                                entry.status === 'CHANGES_REQUIRED' ? 'destructive' : 'outline'
                              }
                              onClick={() =>
                                setDocument(document.document_type, {
                                  status: 'CHANGES_REQUIRED',
                                })
                              }
                            >
                              <XCircle className="size-4" />
                              Needs change
                            </Button>
                          </div>
                          {entry.status === 'CHANGES_REQUIRED' ? (
                            <Input
                              value={entry.note}
                              maxLength={500}
                              onChange={(event) =>
                                setDocument(document.document_type, { note: event.target.value })
                              }
                              placeholder="What is wrong, e.g. page 2 missing"
                              aria-label={`What needs changing in ${document.label}`}
                            />
                          ) : null}
                        </div>
                      ) : (
                        <span className="text-xs text-muted-foreground">
                          {document.review_note ?? '—'}
                        </span>
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      {document.object_file_id ? (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={download.isPending}
                          onClick={() => download.mutate(document.object_file_id as string)}
                        >
                          <Download className="size-4" />
                          Open
                        </Button>
                      ) : null}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        ) : (
          <EmptyState title="No documents" description="Nothing was uploaded with this version." />
        )}
      </SectionCard>

      {reviewable ? (
        <SectionCard
          title="Decision"
          description="Every decision needs a reason. It is kept in the audit log and sent to the owner."
          action={
            uploadedTypes.length ? (
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <Badge variant="success">{acceptedCount} accepted</Badge>
                {flagged.length ? (
                  <Badge variant="destructive">{flagged.length} needs change</Badge>
                ) : null}
                {unreviewedCount ? (
                  <Badge variant="outline">{unreviewedCount} unmarked</Badge>
                ) : null}
              </div>
            ) : null
          }
        >
          {flagged.length ? (
            <p className="mb-3 text-sm text-muted-foreground">
              {flagged.length} document{flagged.length === 1 ? '' : 's'} marked as needing a change.
              Approving accepts every document instead.
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => setDecision('APPROVE')} disabled={flagged.length > 0}>
              <CheckCircle2 className="size-4" />
              Approve and activate
            </Button>
            <Button variant="outline" onClick={() => setDecision('REQUEST_CHANGES')}>
              <FileWarning className="size-4" />
              Request changes
            </Button>
            <Button variant="destructive" onClick={() => setDecision('REJECT')}>
              <XCircle className="size-4" />
              Reject
            </Button>
          </div>
          {flagged.length ? (
            <p className="mt-2 text-xs text-muted-foreground">
              Approve is off while a document is marked as needing a change.
            </p>
          ) : null}
        </SectionCard>
      ) : null}

      <SectionCard title="Versions" description="Every submission from this dealership." flush>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Version</TableHead>
              <TableHead>Submitted</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Reviewed</TableHead>
              <TableHead>Reason</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {detail.versions.map((version) => (
              <TableRow key={version.id}>
                <TableCell>
                  {version.id === submission.id ? (
                    <span className="font-medium">v{version.version} (this one)</span>
                  ) : (
                    <Link
                      className="text-blue-700 hover:underline"
                      href={`/super-admin/onboarding-reviews/${version.id}`}
                    >
                      v{version.version}
                    </Link>
                  )}
                </TableCell>
                <TableCell className="whitespace-nowrap">{when(version.submitted_at)}</TableCell>
                <TableCell>
                  <StatusBadge value={version.status} />
                </TableCell>
                <TableCell className="whitespace-nowrap text-xs">
                  {version.reviewer ? `${version.reviewer} · ${when(version.reviewed_at)}` : '—'}
                </TableCell>
                <TableCell className="max-w-96 truncate text-xs text-muted-foreground">
                  {version.review_note ?? '—'}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </SectionCard>

      <ReasonDialog
        key={decision ?? 'closed'}
        open={decision !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDecision(null);
            setDecisionError(null);
          }
        }}
        title={decision ? decisionCopy[decision].title : ''}
        description={decision ? decisionCopy[decision].description : ''}
        confirmLabel={decision ? decisionCopy[decision].confirm : ''}
        destructive={decision === 'REJECT'}
        minReason={decision ? decisionCopy[decision].minReason : 10}
        error={decisionError}
        onConfirm={submitDecision}
      />
    </PageShell>
  );
}
