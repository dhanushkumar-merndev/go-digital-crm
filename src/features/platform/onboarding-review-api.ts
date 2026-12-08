import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { tenantStatusSchema } from './dealership-api';
import {
  onboardingReviewCompletenessValues,
  onboardingReviewSortValues,
  onboardingReviewStatusValues,
  type OnboardingReviewQuery,
} from './onboarding-review-query';
import { invokePlatformFunction } from './platform-function';

const count = z.coerce.number().int().nonnegative();
export const submissionStatusSchema = z.enum([
  'SUBMITTED',
  'CHANGES_REQUIRED',
  'APPROVED',
  'REJECTED',
]);
export type SubmissionStatus = z.infer<typeof submissionStatusSchema>;

const reviewRowSchema = z.object({
  id: z.uuid(),
  organization_id: z.uuid(),
  version: count,
  organization_name: z.string(),
  legal_name: z.string(),
  gst_number: z.string(),
  status: submissionStatusSchema,
  submitted_at: z.string(),
  reviewed_at: z.string().nullable(),
  review_note: z.string().nullable(),
  owner: z.object({ id: z.uuid(), full_name: z.string(), email: z.string() }).nullable(),
  reviewer: z.string().nullable(),
  document_count: count,
  missing_items: z.array(z.string()),
});
export type OnboardingReviewRow = z.infer<typeof reviewRowSchema>;

const reviewPageSchema = z.object({
  total: count,
  kpis: z.object({
    submitted: count,
    changes_required: count,
    approved: count,
    rejected: count,
    oldest_waiting_at: z.string().nullable(),
  }),
  rows: z.array(reviewRowSchema),
});
export type OnboardingReviewPage = z.infer<typeof reviewPageSchema>;

export async function fetchOnboardingReviews(query: OnboardingReviewQuery, signal?: AbortSignal) {
  const request = createClient().rpc('get_platform_onboarding_review_page', {
    target_search: query.search || null,
    target_status: query.status === 'all' ? 'ALL' : onboardingReviewStatusValues[query.status],
    target_sort: onboardingReviewSortValues[query.sort],
    target_page: query.page,
    target_page_size: query.pageSize,
    target_submitted_from: query.submittedFrom || null,
    target_submitted_to: query.submittedTo || null,
    target_completeness: onboardingReviewCompletenessValues[query.completeness],
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return reviewPageSchema.parse(data);
}

const text = z.string().nullish();
/** What the owner filled in. Older submissions used flat keys; both shapes parse. */
export const onboardingDataSchema = z
  .object({
    business_type: text,
    pan: text,
    website: text,
    primary_email: text,
    primary_phone: text,
    registered_address: z
      .union([
        z.string(),
        z
          .object({
            line1: text,
            line2: text,
            city: text,
            state: text,
            pin: text,
            country: text,
          })
          .partial(),
      ])
      .nullish(),
    authorized_contact: z
      .object({ name: text, designation: text, email: text, phone: text })
      .partial()
      .nullish(),
    dealer: z
      .object({
        oem: text,
        dealer_code: text,
        branch_count: z.union([z.number(), z.string()]).nullish(),
        main_showroom: text,
        operating_notes: text,
      })
      .partial()
      .nullish(),
    billing: z
      .object({
        contact_name: text,
        email: text,
        same_as_registered: z.boolean().nullish(),
        address: text,
      })
      .partial()
      .nullish(),
    // Pre-stepper submissions.
    oem: text,
    dealer_code: text,
    branch_count: z.union([z.number(), z.string()]).nullish(),
    main_showroom: text,
    dealership_license_number: text,
    manufacturer_names: z.union([z.array(z.string()), z.string()]).nullish(),
    contact_phone: text,
    contact_email: text,
  })
  .passthrough();
export type OnboardingData = z.infer<typeof onboardingDataSchema>;

export const documentReviewStatusSchema = z.enum(['UPLOADED', 'ACCEPTED', 'CHANGES_REQUIRED']);
export type DocumentReviewStatus = z.infer<typeof documentReviewStatusSchema>;

const detailSchema = z.object({
  submission: z.object({
    id: z.uuid(),
    organization_id: z.uuid(),
    version: count,
    organization_name: z.string(),
    legal_name: z.string(),
    gst_number: z.string(),
    data: onboardingDataSchema,
    status: submissionStatusSchema,
    submitted_at: z.string(),
    submitted_by: z.string().nullable(),
    reviewed_at: z.string().nullable(),
    reviewed_by: z.string().nullable(),
    review_note: z.string().nullable(),
  }),
  organization: z
    .object({
      id: z.uuid(),
      name: z.string(),
      slug: z.string(),
      status: tenantStatusSchema,
      created_at: z.string(),
      plan: z.string().nullable(),
      owner: z
        .object({
          id: z.uuid(),
          full_name: z.string(),
          email: z.string(),
          phone: z.string().nullable(),
          mfa_enrolled: z.boolean().nullable(),
        })
        .nullable(),
    })
    .nullable(),
  documents: z.array(
    z.object({
      document_type: z.string(),
      label: z.string(),
      required: z.boolean(),
      object_file_id: z.uuid().nullable(),
      file_name: z.string().nullable(),
      mime_type: z.string().nullable(),
      size_bytes: z.coerce.number().nullable(),
      uploaded_at: z.string().nullable(),
      review_status: documentReviewStatusSchema.nullable(),
      review_note: z.string().nullable(),
      unchanged_from_previous: z.boolean(),
    }),
  ),
  missing_items: z.array(z.string()),
  versions: z.array(
    z.object({
      id: z.uuid(),
      version: count,
      status: submissionStatusSchema,
      submitted_at: z.string(),
      reviewed_at: z.string().nullable(),
      review_note: z.string().nullable(),
      reviewer: z.string().nullable(),
    }),
  ),
});
export type OnboardingReviewDetail = z.infer<typeof detailSchema>;

export async function fetchOnboardingReviewDetail(submissionId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_platform_onboarding_review_detail', {
    target_submission_id: submissionId,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return detailSchema.parse(data);
}

export type OnboardingDecision = 'APPROVE' | 'REQUEST_CHANGES' | 'REJECT';

export type DocumentReview = {
  document_type: string;
  status: 'ACCEPTED' | 'CHANGES_REQUIRED';
  note?: string;
};

/** Records the decision and emails the owner. `email_status` says whether it went. */
export async function reviewTenantOnboarding(input: {
  submissionId: string;
  decision: OnboardingDecision;
  note: string;
  documents: DocumentReview[];
}) {
  return invokePlatformFunction<{
    submission_id: string;
    organization_id: string;
    status: string;
    email_status: 'SENT' | 'FAILED' | 'SKIPPED';
  }>(
    'platform-onboarding-review',
    {
      submission_id: input.submissionId,
      decision: input.decision,
      note: input.note.trim(),
      documents: input.documents.map((document) => ({
        ...document,
        note: document.note?.trim() || undefined,
      })),
    },
    'ONBOARDING_REVIEW_FAILED',
  );
}

export const onboardingReviewErrorMessages: Record<string, string> = {
  SUBMITTED_ONBOARDING_NOT_FOUND:
    'This submission was already reviewed. Refresh to see the latest version.',
  TENANT_NOT_UNDER_REVIEW: 'The dealership is no longer under review.',
  INVALID_PAYLOAD: 'Write a reason: at least 5 characters to approve, 10 otherwise.',
  INVALID_ONBOARDING_DECISION: 'One of the document notes is too long or not valid.',
  SUPER_ADMIN_MFA_REQUIRED: 'Verify your authenticator code again, then retry.',
};

type DownloadResult = {
  download_url: string;
  expires_at: string;
  file_name: string;
  mime_type: string;
  size_bytes: number;
};

/** A short-lived signed link to one private onboarding document. */
export async function createOnboardingDocumentDownload(objectFileId: string) {
  return invokePlatformFunction<DownloadResult>(
    'presign-download',
    { object_file_id: objectFileId },
    'DOCUMENT_DOWNLOAD_FAILED',
  );
}

/** Throws unless the caller is a Super Admin with a verified MFA session. */
export async function assertPlatformReviewAccess() {
  const { data, error } = await createClient().rpc('get_access_context');
  if (error) throw error;
  const context = data as {
    destination?: string;
    role_key?: string;
    mfa_satisfied?: boolean;
  } | null;
  if (
    context?.destination !== 'CRM' ||
    context.role_key !== 'super-admin' ||
    context.mfa_satisfied !== true
  )
    throw new Error('PLATFORM_REVIEW_ACCESS_REQUIRED');
  return true;
}
