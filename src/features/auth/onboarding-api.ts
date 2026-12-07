import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { invokePlatformFunction } from '@/features/platform/platform-function';

/** What the owner fills in, step by step. Saved as a draft after every step. */
export type OnboardingDraft = {
  organization_name: string;
  legal_name: string;
  gst_number: string;
  business_type: string;
  pan: string;
  website: string;
  primary_email: string;
  primary_phone: string;
  registered_address: {
    line1: string;
    line2: string;
    city: string;
    state: string;
    pin: string;
    country: string;
  };
  authorized_contact: { name: string; designation: string; email: string; phone: string };
  dealer: {
    oem: string;
    dealer_code: string;
    branch_count: string;
    main_showroom: string;
    operating_notes: string;
  };
  billing: { contact_name: string; email: string; same_as_registered: boolean; address: string };
};

const str = (value: unknown) =>
  typeof value === 'string' ? value : value == null ? '' : String(value);
const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/**
 * A saved draft in today's shape. Older submissions used flat keys (contact_email, a
 * one-line address, manufacturer_names, top-level oem); they are lifted into place so the
 * owner sees what they already gave, and nothing unknown is saved back.
 */
export function normalizeDraft(raw: unknown): OnboardingDraft {
  const data = obj(raw);
  const address = data.registered_address;
  const addressObject = obj(address);
  const dealer = obj(data.dealer);
  const contact = obj(data.authorized_contact);
  const billing = obj(data.billing);
  const manufacturers = Array.isArray(data.manufacturer_names)
    ? data.manufacturer_names.map(str).join(', ')
    : str(data.manufacturer_names);
  return {
    organization_name: str(data.organization_name),
    legal_name: str(data.legal_name),
    gst_number: str(data.gst_number),
    business_type: str(data.business_type),
    pan: str(data.pan),
    website: str(data.website),
    primary_email: str(data.primary_email || data.contact_email),
    primary_phone: str(data.primary_phone || data.contact_phone),
    registered_address: {
      line1: typeof address === 'string' ? address : str(addressObject.line1),
      line2: str(addressObject.line2),
      city: str(addressObject.city),
      state: str(addressObject.state),
      pin: str(addressObject.pin),
      country: str(addressObject.country) || 'India',
    },
    authorized_contact: {
      name: str(contact.name),
      designation: str(contact.designation),
      email: str(contact.email || data.contact_email),
      phone: str(contact.phone || data.contact_phone),
    },
    dealer: {
      oem: str(dealer.oem || data.oem || manufacturers),
      dealer_code: str(dealer.dealer_code || data.dealer_code || data.dealership_license_number),
      branch_count: str(dealer.branch_count ?? data.branch_count),
      main_showroom: str(dealer.main_showroom || data.main_showroom),
      operating_notes: str(dealer.operating_notes),
    },
    billing: {
      contact_name: str(billing.contact_name),
      email: str(billing.email),
      same_as_registered: billing.same_as_registered !== false,
      address: str(billing.address),
    },
  };
}

/** The draft as stored: trimmed, empty optional values dropped. */
export function toStoredDraft(draft: OnboardingDraft) {
  const clean = (record: Record<string, string | boolean>) =>
    Object.fromEntries(
      Object.entries(record)
        .map(([key, value]) => [key, typeof value === 'string' ? value.trim() : value])
        .filter(([, value]) => value !== ''),
    );
  return {
    organization_name: draft.organization_name.trim(),
    legal_name: draft.legal_name.trim(),
    gst_number: draft.gst_number.trim().toUpperCase(),
    ...clean({
      business_type: draft.business_type,
      pan: draft.pan.toUpperCase(),
      website: draft.website,
      primary_email: draft.primary_email.toLowerCase(),
      primary_phone: draft.primary_phone,
    }),
    registered_address: clean(draft.registered_address),
    authorized_contact: clean({
      ...draft.authorized_contact,
      email: draft.authorized_contact.email.toLowerCase(),
    }),
    dealer: clean(draft.dealer),
    billing: clean({ ...draft.billing, email: draft.billing.email.toLowerCase() }),
  };
}

const gstinPattern = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const panPattern = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const digits = (value: string) => value.replace(/\D/g, '').length;

export const onboardingSteps = [
  'business',
  'address',
  'contact',
  'dealer',
  'billing',
  'documents',
  'review',
] as const;
export type OnboardingStep = (typeof onboardingSteps)[number];

export const onboardingStepLabels: Record<OnboardingStep, string> = {
  business: 'Business',
  address: 'Address',
  contact: 'Contact',
  dealer: 'Dealership',
  billing: 'Billing',
  documents: 'Documents',
  review: 'Review',
};

/** Field problems for one step, keyed by field path. The server checks the same rules. */
export function validateStep(
  step: OnboardingStep,
  draft: OnboardingDraft,
  documentTypes: OnboardingDocumentType[] = [],
  documents: Record<string, string> = {},
): Record<string, string> {
  const problems: Record<string, string> = {};
  const need = (ok: boolean, key: string, message: string) => {
    if (!ok) problems[key] = message;
  };
  if (step === 'business') {
    need(
      draft.organization_name.trim().length >= 2,
      'organization_name',
      'Enter the dealership name.',
    );
    need(draft.legal_name.trim().length >= 2, 'legal_name', 'Enter the legal company name.');
    need(
      gstinPattern.test(draft.gst_number.trim().toUpperCase()),
      'gst_number',
      'Enter a valid 15-character GSTIN.',
    );
    need(
      !draft.pan.trim() || panPattern.test(draft.pan.trim().toUpperCase()),
      'pan',
      'PAN is 10 characters, like ABCDE1234F.',
    );
    need(emailPattern.test(draft.primary_email.trim()), 'primary_email', 'Enter a valid email.');
    need(digits(draft.primary_phone) >= 10, 'primary_phone', 'Enter a 10-digit phone number.');
  }
  if (step === 'address') {
    const address = draft.registered_address;
    need(address.line1.trim().length >= 3, 'registered_address.line1', 'Enter the street address.');
    need(address.city.trim().length >= 2, 'registered_address.city', 'Enter the city.');
    need(address.state.trim().length >= 2, 'registered_address.state', 'Enter the state.');
    need(
      /^[1-9][0-9]{5}$/.test(address.pin.trim()),
      'registered_address.pin',
      'Enter a 6-digit PIN.',
    );
  }
  if (step === 'contact') {
    const contact = draft.authorized_contact;
    need(contact.name.trim().length >= 2, 'authorized_contact.name', 'Enter the contact name.');
    need(
      emailPattern.test(contact.email.trim()),
      'authorized_contact.email',
      'Enter a valid email.',
    );
  }
  if (step === 'dealer') {
    need(draft.dealer.oem.trim().length >= 2, 'dealer.oem', 'Enter the brand you sell.');
  }
  if (step === 'billing' && draft.billing.email.trim()) {
    need(emailPattern.test(draft.billing.email.trim()), 'billing.email', 'Enter a valid email.');
  }
  if (step === 'documents') {
    for (const type of documentTypes)
      if (type.required && !documents[type.key]) problems[type.key] = `Upload ${type.label}.`;
  }
  return problems;
}

const documentTypeSchema = z.object({
  key: z.string(),
  label: z.string(),
  description: z.string().nullable(),
  required: z.boolean(),
});
export type OnboardingDocumentType = z.infer<typeof documentTypeSchema>;

const stateSchema = z.object({
  organization: z.object({
    id: z.uuid(),
    name: z.string(),
    status: z.enum(['ONBOARDING', 'UNDER_REVIEW', 'CHANGES_REQUIRED']),
  }),
  draft: z.object({
    data: z.unknown(),
    documents: z.record(z.string(), z.string()),
    version: z.number().int().nonnegative(),
    updated_at: z.string().nullable(),
  }),
  files: z.record(
    z.string(),
    z.object({
      file_name: z.string().nullable(),
      mime_type: z.string().nullable(),
      size_bytes: z.coerce.number().nullable(),
    }),
  ),
  document_types: z.array(documentTypeSchema),
  latest_submission: z
    .object({
      id: z.uuid(),
      version: z.number(),
      status: z.enum(['SUBMITTED', 'CHANGES_REQUIRED', 'APPROVED', 'REJECTED']),
      submitted_at: z.string(),
      reviewed_at: z.string().nullable(),
      review_note: z.string().nullable(),
      documents: z.array(
        z.object({
          document_type: z.string(),
          object_file_id: z.uuid(),
          review_status: z.enum(['UPLOADED', 'ACCEPTED', 'CHANGES_REQUIRED']),
          review_note: z.string().nullable(),
        }),
      ),
    })
    .nullable(),
  support: z
    .object({
      email: z.string().nullable().optional(),
      phone: z.string().nullable().optional(),
      hours: z.string().nullable().optional(),
    })
    .nullable(),
  review_days: z.coerce.number().nullable(),
});
export type OnboardingState = z.infer<typeof stateSchema>;

export async function fetchOnboardingState() {
  const { data, error } = await createClient().rpc('get_tenant_onboarding_state');
  if (error) throw error;
  return stateSchema.parse(data);
}

export class DraftConflictError extends Error {}

export async function saveOnboardingDraft(input: {
  draft: OnboardingDraft;
  documents: Record<string, string>;
  version: number;
}) {
  const { data, error } = await createClient().rpc('save_tenant_onboarding_draft', {
    target_data: toStoredDraft(input.draft),
    target_documents: input.documents,
    target_version: input.version,
  });
  if (error) {
    if (error.code === 'PT409' || error.message === 'ONBOARDING_DRAFT_CONFLICT')
      throw new DraftConflictError('ONBOARDING_DRAFT_CONFLICT');
    throw error;
  }
  return z.object({ version: z.number(), saved_at: z.string() }).parse(data);
}

export async function submitOnboarding() {
  return invokePlatformFunction<{ submission_id: string; version: number; status: string }>(
    'onboarding-submit',
    {},
    'ONBOARDING_SUBMIT_FAILED',
  );
}

export const acceptedDocumentTypes = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];
export const maxDocumentBytes = 25 * 1024 * 1024;

async function sha256Base64(buffer: ArrayBuffer) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
  let binary = '';
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Uploads one private document straight to object storage; returns its file id. */
export async function uploadOnboardingDocument(organizationId: string, file: File) {
  const checksum = await sha256Base64(await file.arrayBuffer());
  const presign = await invokePlatformFunction<{
    upload_intent_id: string;
    upload_url: string;
    required_headers: Record<string, string>;
  }>(
    'presign-upload',
    {
      organization_id: organizationId,
      branch_id: null,
      resource_type: 'organization',
      resource_id: organizationId,
      file_name: file.name,
      mime_type: file.type,
      size_bytes: file.size,
      checksum_sha256: checksum,
    },
    'UPLOAD_PRESIGN_FAILED',
  );
  const upload = await fetch(presign.upload_url, {
    method: 'PUT',
    headers: presign.required_headers,
    body: file,
  });
  if (!upload.ok) throw new Error('UPLOAD_TRANSFER_FAILED');
  const finalized = await invokePlatformFunction<{ object_file_id: string }>(
    'object-upload-finalize',
    { upload_intent_id: presign.upload_intent_id },
    'UPLOAD_FINALIZE_FAILED',
  );
  return finalized.object_file_id;
}
