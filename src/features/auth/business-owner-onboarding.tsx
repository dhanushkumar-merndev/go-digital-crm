'use client';

import {
  Building2,
  Check,
  CheckCircle2,
  CircleHelp,
  Clock3,
  FileCheck2,
  LoaderCircle,
  LogOut,
  Mail,
  Phone,
  UploadCloud,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { PlatformActionError } from '@/features/platform/platform-function';
import { HelpSheet } from '@/features/support/help-sheet';
import { createClient } from '@/lib/supabase/client';
import { cn } from '@/lib/utils';
import {
  acceptedDocumentTypes,
  DraftConflictError,
  fetchOnboardingState,
  maxDocumentBytes,
  normalizeDraft,
  onboardingStepLabels,
  onboardingSteps,
  saveOnboardingDraft,
  submitOnboarding,
  uploadOnboardingDocument,
  validateStep,
  type OnboardingDraft,
  type OnboardingState,
  type OnboardingStep,
} from './onboarding-api';

const dateTime = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' });

/** Removes one key without mutating the original. */
function without(record: Record<string, string>, key: string) {
  const next = { ...record };
  delete next[key];
  return next;
}

function Shell({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [helpOpen, setHelpOpen] = useState(false);
  async function signOut() {
    try {
      await createClient().auth.signOut({ scope: 'local' });
    } finally {
      router.replace('/login');
      router.refresh();
    }
  }
  return (
    <main className="min-h-[calc(100vh/var(--canvas-zoom,1))] bg-muted/40 p-4 md:p-8">
      <div className="mx-auto max-w-4xl space-y-6">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-sm font-medium text-primary">
            <Building2 className="size-4" /> Go Digital Marketing CRM
          </div>
          <div className="flex items-center gap-1">
            <Button variant="ghost" size="sm" onClick={() => setHelpOpen(true)}>
              <CircleHelp className="size-4" />
              Help & support
            </Button>
            <Button variant="ghost" size="sm" onClick={() => void signOut()}>
              <LogOut className="size-4" />
              Sign out
            </Button>
          </div>
        </div>
        {children}
      </div>
      <HelpSheet open={helpOpen} onOpenChange={setHelpOpen} />
    </main>
  );
}

function Field({
  label,
  hint,
  error,
  className,
  children,
}: {
  label: string;
  hint?: string;
  error?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    // A wrapping <label> ties the caption to its control without threading ids through.
    <label className={cn('grid gap-1.5', className)}>
      <span className="text-sm font-medium leading-none">{label}</span>
      {children}
      {error ? (
        <span className="text-xs text-destructive">{error}</span>
      ) : hint ? (
        <span className="text-xs text-muted-foreground">{hint}</span>
      ) : null}
    </label>
  );
}

function UnderReview({ state }: { state: OnboardingState }) {
  const submission = state.latest_submission;
  const support = state.support;
  return (
    <Shell>
      <Card>
        <CardContent className="flex flex-col items-center p-10 text-center">
          <div className="grid size-14 place-items-center rounded-full bg-blue-50 text-blue-700">
            <Clock3 className="size-7" />
          </div>
          <h1 className="mt-5 text-xl font-bold">Application under review</h1>
          <p className="mt-3 max-w-md text-sm leading-6 text-muted-foreground">
            Your dealership information has been submitted. Our team is checking the details and
            documents
            {state.review_days ? `, usually within ${state.review_days} working days` : ''}. We will
            email you when it is done.
          </p>
          <dl className="mt-6 grid w-full max-w-md grid-cols-2 gap-3 rounded-lg border p-4 text-left text-sm">
            <dt className="text-muted-foreground">Dealership</dt>
            <dd className="font-medium">{state.organization.name}</dd>
            <dt className="text-muted-foreground">Submitted</dt>
            <dd className="font-medium">
              {submission ? dateTime.format(new Date(submission.submitted_at)) : '—'}
            </dd>
            <dt className="text-muted-foreground">Version</dt>
            <dd className="font-medium">{submission ? `v${submission.version}` : '—'}</dd>
            <dt className="text-muted-foreground">Status</dt>
            <dd>
              <Badge variant="info">Under review</Badge>
            </dd>
          </dl>
          {support?.email || support?.phone ? (
            <div className="mt-5 grid gap-1 text-sm text-muted-foreground">
              <p className="font-medium text-foreground">Need help?</p>
              {support.email ? (
                <a
                  className="inline-flex items-center gap-1.5 hover:underline"
                  href={`mailto:${support.email}`}
                >
                  <Mail className="size-4" /> {support.email}
                </a>
              ) : null}
              {support.phone ? (
                <a
                  className="inline-flex items-center gap-1.5 hover:underline"
                  href={`tel:${support.phone}`}
                >
                  <Phone className="size-4" /> {support.phone}
                </a>
              ) : null}
              {support.hours ? <p className="text-xs">{support.hours}</p> : null}
            </div>
          ) : null}
          <Button className="mt-6" variant="outline" onClick={() => window.location.reload()}>
            Check review status
          </Button>
        </CardContent>
      </Card>
    </Shell>
  );
}

export function BusinessOwnerOnboarding() {
  const [state, setState] = useState<OnboardingState>();
  const [loadError, setLoadError] = useState(false);
  const [draft, setDraft] = useState<OnboardingDraft>(() => normalizeDraft({}));
  const [documents, setDocuments] = useState<Record<string, string>>({});
  const [files, setFiles] = useState<OnboardingState['files']>({});
  const [version, setVersion] = useState(0);
  const [step, setStep] = useState<OnboardingStep>('business');
  const [reached, setReached] = useState(0);
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<{ tone: 'error' | 'info'; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [uploading, setUploading] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const load = useCallback(async () => {
    try {
      const next = await fetchOnboardingState();
      const savedDraft = normalizeDraft(next.draft.data);
      setState(next);
      setDraft(savedDraft);
      setDocuments(next.draft.documents);
      // Coming back to a saved draft opens the first step that still needs something; every
      // step before it stays reachable, so finished steps are not walked through again.
      if (next.draft.version > 0) {
        const firstIncomplete = onboardingSteps.findIndex(
          (candidate) =>
            Object.keys(
              validateStep(candidate, savedDraft, next.document_types, next.draft.documents),
            ).length > 0,
        );
        const resumeAt = firstIncomplete === -1 ? onboardingSteps.length - 1 : firstIncomplete;
        setReached((current) => Math.max(current, resumeAt));
        setStep(onboardingSteps[resumeAt]);
      }
      setFiles(next.files);
      setVersion(next.draft.version);
      setSavedAt(next.draft.updated_at);
      setLoadError(false);
    } catch {
      setLoadError(true);
    }
  }, []);

  useEffect(() => {
    // Initial load of the owner's onboarding record.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  if (loadError)
    return (
      <Shell>
        <Alert variant="destructive">
          <AlertTitle>Your onboarding record could not be loaded</AlertTitle>
          <AlertDescription>
            Refresh the page. If it keeps failing, sign out and sign in again with your
            authenticator code.
          </AlertDescription>
        </Alert>
        <Button variant="outline" onClick={() => void load()}>
          Try again
        </Button>
      </Shell>
    );
  if (!state)
    return (
      <main className="grid min-h-[calc(100vh/var(--canvas-zoom,1))] place-items-center bg-muted/40 p-6">
        <LoaderCircle
          className="size-7 animate-spin text-primary"
          aria-label="Loading onboarding"
        />
      </main>
    );
  if (state.organization.status === 'UNDER_REVIEW') return <UnderReview state={state} />;

  const currentState = state;
  const stepIndex = onboardingSteps.indexOf(step);
  const latest = currentState.latest_submission;
  const reviewByType = new Map(
    (latest?.status === 'CHANGES_REQUIRED' ? latest.documents : []).map((document) => [
      document.document_type,
      document,
    ]),
  );

  const update = (path: string, value: string | boolean) => {
    setDraft((current) => {
      const [head, tail] = path.split('.') as [keyof OnboardingDraft, string | undefined];
      if (!tail) return { ...current, [head]: value };
      return {
        ...current,
        [head]: { ...(current[head] as Record<string, unknown>), [tail]: value },
      };
    });
    if (problems[path]) setProblems((current) => without(current, path));
  };
  const text = (path: string) => {
    const [head, tail] = path.split('.') as [keyof OnboardingDraft, string | undefined];
    const value = tail ? (draft[head] as Record<string, unknown>)[tail] : draft[head];
    return typeof value === 'string' ? value : '';
  };
  const input = (path: string, props: React.ComponentProps<typeof Input> = {}) => (
    <Input
      value={text(path)}
      onChange={(event) => update(path, event.target.value)}
      aria-invalid={Boolean(problems[path])}
      {...props}
    />
  );

  async function save(nextDocuments = documents) {
    setSaving(true);
    try {
      const result = await saveOnboardingDraft({ draft, documents: nextDocuments, version });
      setVersion(result.version);
      setSavedAt(result.saved_at);
      return true;
    } catch (error) {
      if (error instanceof DraftConflictError) {
        setNotice({
          tone: 'error',
          text: 'Your onboarding was changed in another tab or by another session. The latest saved version has been loaded; check it and continue.',
        });
        await load();
      } else {
        setNotice({ tone: 'error', text: 'Your changes could not be saved. Try again.' });
      }
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function goNext() {
    const found = validateStep(step, draft, currentState.document_types, documents);
    setProblems(found);
    if (Object.keys(found).length) return;
    setNotice(null);
    if (!(await save())) return;
    const next = onboardingSteps[stepIndex + 1];
    if (next) {
      setStep(next);
      setReached((current) => Math.max(current, stepIndex + 1));
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }

  async function chooseFile(typeKey: string, file: File | undefined) {
    if (!file) return;
    if (
      !acceptedDocumentTypes.includes(file.type) ||
      file.size < 1 ||
      file.size > maxDocumentBytes
    ) {
      setProblems((current) => ({
        ...current,
        [typeKey]: 'Use a PDF, JPEG, PNG or WebP file of up to 25 MB.',
      }));
      return;
    }
    setUploading(typeKey);
    setProblems((current) => without(current, typeKey));
    try {
      const fileId = await uploadOnboardingDocument(currentState.organization.id, file);
      const nextDocuments = { ...documents, [typeKey]: fileId };
      setDocuments(nextDocuments);
      setFiles((current) => ({
        ...current,
        [fileId]: { file_name: file.name, mime_type: file.type, size_bytes: file.size },
      }));
      await save(nextDocuments);
    } catch {
      setProblems((current) => ({
        ...current,
        [typeKey]: 'The upload did not finish. Try again.',
      }));
    } finally {
      setUploading(null);
    }
  }

  async function submit() {
    for (const candidate of onboardingSteps) {
      const found = validateStep(candidate, draft, currentState.document_types, documents);
      if (Object.keys(found).length) {
        setStep(candidate);
        setProblems(found);
        setNotice({ tone: 'error', text: 'Some details are missing. They are marked below.' });
        return;
      }
    }
    setSubmitting(true);
    setNotice(null);
    try {
      if (!(await save())) return;
      await submitOnboarding();
      await load();
    } catch (error) {
      const code = error instanceof PlatformActionError ? error.code : '';
      const missing =
        error instanceof PlatformActionError &&
        Array.isArray((error.details as { missing?: unknown } | undefined)?.missing)
          ? ((error.details as { missing: string[] }).missing ?? [])
          : [];
      setNotice({
        tone: 'error',
        text:
          code === 'ONBOARDING_INCOMPLETE' && missing.length
            ? `Still missing: ${missing.join(', ')}.`
            : code === 'ONBOARDING_DOCUMENTS_INVALID'
              ? 'One of the documents is no longer available. Upload it again.'
              : 'Onboarding could not be submitted. Your saved details are safe; try again.',
      });
    } finally {
      setSubmitting(false);
    }
  }

  const flaggedDocuments = [...reviewByType.values()].filter(
    (document) => document.review_status === 'CHANGES_REQUIRED',
  );

  return (
    <Shell>
      <div>
        <h1 className="text-2xl font-bold">Complete dealership onboarding</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Seven short steps. Your progress is saved after each one, so you can stop and come back.
          Documents are private and only our review team sees them.
        </p>
      </div>

      {currentState.organization.status === 'CHANGES_REQUIRED' && latest?.review_note ? (
        <Alert className="border-amber-200 bg-amber-50 text-amber-900">
          <AlertTitle>Changes requested</AlertTitle>
          <AlertDescription>
            <p>{latest.review_note}</p>
            {flaggedDocuments.length ? (
              <ul className="mt-2 list-disc pl-5">
                {flaggedDocuments.map((document) => (
                  <li key={document.document_type}>
                    {currentState.document_types.find((type) => type.key === document.document_type)
                      ?.label ?? document.document_type}
                    {document.review_note ? `: ${document.review_note}` : ''}
                  </li>
                ))}
              </ul>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      {notice ? (
        <Alert variant={notice.tone === 'error' ? 'destructive' : 'default'} role="alert">
          <AlertDescription>{notice.text}</AlertDescription>
        </Alert>
      ) : null}

      <nav aria-label="Onboarding steps" className="overflow-x-auto">
        <ol className="flex min-w-max gap-1">
          {onboardingSteps.map((candidate, index) => {
            const done = index < reached || index < stepIndex;
            const active = candidate === step;
            return (
              <li key={candidate}>
                <button
                  type="button"
                  disabled={index > reached}
                  onClick={() => {
                    setProblems({});
                    setStep(candidate);
                  }}
                  className={cn(
                    'flex items-center gap-2 rounded-md px-3 py-2 text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-50',
                    active
                      ? 'bg-background font-medium shadow-sm'
                      : 'text-muted-foreground hover:bg-background/60',
                  )}
                  aria-current={active ? 'step' : undefined}
                >
                  <span
                    className={cn(
                      'grid size-6 place-items-center rounded-full border text-xs',
                      done && !active && 'border-primary bg-primary text-primary-foreground',
                      active && 'border-primary text-primary',
                    )}
                  >
                    {done && !active ? <Check className="size-3.5" /> : index + 1}
                  </span>
                  {onboardingStepLabels[candidate]}
                </button>
              </li>
            );
          })}
        </ol>
      </nav>

      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (step === 'review') void submit();
          else void goNext();
        }}
      >
        <Card>
          {step === 'business' ? (
            <>
              <CardHeader>
                <CardTitle>Business information</CardTitle>
                <CardDescription>
                  Use the names exactly as they appear on your GST certificate.
                </CardDescription>
              </CardHeader>
              <CardContent className="grid gap-4 md:grid-cols-2">
                <Field
                  label="Dealership name"
                  error={problems.organization_name}
                  hint="What your staff and customers see."
                >
                  {input('organization_name', { maxLength: 160 })}
                </Field>
                <Field label="Legal company name" error={problems.legal_name}>
                  {input('legal_name', { maxLength: 200 })}
                </Field>
                <Field label="GSTIN" error={problems.gst_number}>
                  <Input
                    value={draft.gst_number}
                    onChange={(event) =>
                      update('gst_number', event.target.value.toUpperCase().slice(0, 15))
                    }
                    aria-invalid={Boolean(problems.gst_number)}
                    className="font-mono"
                  />
                </Field>
                <Field label="Company PAN (optional)" error={problems.pan}>
                  <Input
                    value={draft.pan}
                    onChange={(event) =>
                      update('pan', event.target.value.toUpperCase().slice(0, 10))
                    }
                    aria-invalid={Boolean(problems.pan)}
                    className="font-mono"
                  />
                </Field>
                <Field
                  label="Business type (optional)"
                  hint="Private limited, partnership, proprietorship…"
                >
                  {input('business_type', { maxLength: 80 })}
                </Field>
                <Field label="Website (optional)">
                  {input('website', { maxLength: 200, type: 'url', placeholder: 'https://' })}
                </Field>
                <Field label="Primary email" error={problems.primary_email}>
                  {input('primary_email', { type: 'email', maxLength: 200 })}
                </Field>
                <Field label="Primary phone" error={problems.primary_phone}>
                  {input('primary_phone', { type: 'tel', maxLength: 20 })}
                </Field>
              </CardContent>
            </>
          ) : null}

          {step === 'address' ? (
            <>
              <CardHeader>
                <CardTitle>Registered address</CardTitle>
                <CardDescription>The address on your GST registration.</CardDescription>
              </CardHeader>
              <CardContent className="grid gap-4 md:grid-cols-2">
                <Field
                  label="Address line 1"
                  error={problems['registered_address.line1']}
                  className="md:col-span-2"
                >
                  {input('registered_address.line1', { maxLength: 200 })}
                </Field>
                <Field label="Address line 2 (optional)" className="md:col-span-2">
                  {input('registered_address.line2', { maxLength: 200 })}
                </Field>
                <Field label="City" error={problems['registered_address.city']}>
                  {input('registered_address.city', { maxLength: 80 })}
                </Field>
                <Field label="State" error={problems['registered_address.state']}>
                  {input('registered_address.state', { maxLength: 80 })}
                </Field>
                <Field label="PIN code" error={problems['registered_address.pin']}>
                  {input('registered_address.pin', { inputMode: 'numeric', maxLength: 6 })}
                </Field>
                <Field label="Country">
                  {input('registered_address.country', { maxLength: 80 })}
                </Field>
              </CardContent>
            </>
          ) : null}

          {step === 'contact' ? (
            <>
              <CardHeader>
                <CardTitle>Authorised contact</CardTitle>
                <CardDescription>
                  The person we contact about this dealership. It can be you.
                </CardDescription>
              </CardHeader>
              <CardContent className="grid gap-4 md:grid-cols-2">
                <Field label="Full name" error={problems['authorized_contact.name']}>
                  {input('authorized_contact.name', { maxLength: 120 })}
                </Field>
                <Field label="Designation (optional)">
                  {input('authorized_contact.designation', { maxLength: 80 })}
                </Field>
                <Field label="Email" error={problems['authorized_contact.email']}>
                  {input('authorized_contact.email', { type: 'email', maxLength: 200 })}
                </Field>
                <Field label="Phone (optional)">
                  {input('authorized_contact.phone', { type: 'tel', maxLength: 20 })}
                </Field>
              </CardContent>
            </>
          ) : null}

          {step === 'dealer' ? (
            <>
              <CardHeader>
                <CardTitle>Dealership information</CardTitle>
                <CardDescription>
                  About the brand you sell and how many showrooms you run.
                </CardDescription>
              </CardHeader>
              <CardContent className="grid gap-4 md:grid-cols-2">
                <Field
                  label="Brand / OEM"
                  error={problems['dealer.oem']}
                  hint="For example Honda, Mahindra, Tata."
                >
                  {input('dealer.oem', { maxLength: 120 })}
                </Field>
                <Field label="Dealer code (optional)" hint="The code your manufacturer gave you.">
                  {input('dealer.dealer_code', { maxLength: 60 })}
                </Field>
                <Field label="Number of showrooms (optional)">
                  {input('dealer.branch_count', { inputMode: 'numeric', maxLength: 4 })}
                </Field>
                <Field label="Main showroom (optional)">
                  {input('dealer.main_showroom', { maxLength: 160 })}
                </Field>
                <Field label="Anything else we should know (optional)" className="md:col-span-2">
                  <Textarea
                    rows={3}
                    maxLength={1000}
                    value={draft.dealer.operating_notes}
                    onChange={(event) => update('dealer.operating_notes', event.target.value)}
                  />
                </Field>
              </CardContent>
            </>
          ) : null}

          {step === 'billing' ? (
            <>
              <CardHeader>
                <CardTitle>Billing</CardTitle>
                <CardDescription>Who receives invoices. All fields are optional.</CardDescription>
              </CardHeader>
              <CardContent className="grid gap-4 md:grid-cols-2">
                <Field label="Billing contact">
                  {input('billing.contact_name', { maxLength: 120 })}
                </Field>
                <Field label="Billing email" error={problems['billing.email']}>
                  {input('billing.email', { type: 'email', maxLength: 200 })}
                </Field>
                <label className="flex items-center gap-2 text-sm md:col-span-2">
                  <Checkbox
                    checked={draft.billing.same_as_registered}
                    onCheckedChange={(checked) =>
                      update('billing.same_as_registered', checked === true)
                    }
                  />
                  Billing address is the same as the registered address
                </label>
                {!draft.billing.same_as_registered ? (
                  <Field label="Billing address" className="md:col-span-2">
                    <Textarea
                      rows={3}
                      maxLength={400}
                      value={draft.billing.address}
                      onChange={(event) => update('billing.address', event.target.value)}
                    />
                  </Field>
                ) : null}
              </CardContent>
            </>
          ) : null}

          {step === 'documents' ? (
            <>
              <CardHeader>
                <CardTitle>Documents</CardTitle>
                <CardDescription>
                  PDF or image, up to 25 MB each. Each file uploads as soon as you choose it.
                </CardDescription>
              </CardHeader>
              <CardContent className="grid gap-3">
                {currentState.document_types.map((type) => {
                  const fileId = documents[type.key];
                  const file = fileId ? files[fileId] : undefined;
                  const review = reviewByType.get(type.key);
                  const replaced = review && fileId && review.object_file_id !== fileId;
                  const status = !fileId
                    ? { label: 'Missing', variant: type.required ? 'destructive' : 'secondary' }
                    : replaced
                      ? { label: 'New file', variant: 'info' }
                      : review?.review_status === 'ACCEPTED'
                        ? { label: 'Accepted', variant: 'success' }
                        : review?.review_status === 'CHANGES_REQUIRED'
                          ? { label: 'Change needed', variant: 'warning' }
                          : { label: 'Uploaded', variant: 'info' };
                  return (
                    <div
                      key={type.key}
                      className={cn(
                        'flex flex-col gap-3 rounded-lg border p-4 md:flex-row md:items-center',
                        problems[type.key] && 'border-destructive',
                      )}
                    >
                      <FileCheck2 className="size-5 shrink-0 text-primary" />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="font-medium">{type.label}</p>
                          {!type.required ? (
                            <span className="text-xs text-muted-foreground">Optional</span>
                          ) : null}
                          <Badge variant={status.variant as 'success'}>{status.label}</Badge>
                        </div>
                        {type.description ? (
                          <p className="text-xs text-muted-foreground">{type.description}</p>
                        ) : null}
                        {review?.review_status === 'CHANGES_REQUIRED' &&
                        !replaced &&
                        review.review_note ? (
                          <p className="mt-1 text-xs text-amber-800">
                            Reviewer: {review.review_note}
                          </p>
                        ) : null}
                        {file?.file_name ? (
                          <p className="mt-1 truncate text-xs text-muted-foreground">
                            {file.file_name}
                          </p>
                        ) : null}
                        {problems[type.key] ? (
                          <p className="mt-1 text-xs text-destructive">{problems[type.key]}</p>
                        ) : null}
                      </div>
                      <Button
                        asChild
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={uploading !== null}
                      >
                        <label className="cursor-pointer">
                          {uploading === type.key ? (
                            <LoaderCircle className="size-4 animate-spin" />
                          ) : (
                            <UploadCloud className="size-4" />
                          )}
                          {uploading === type.key ? 'Uploading…' : fileId ? 'Replace' : 'Upload'}
                          <input
                            type="file"
                            className="sr-only"
                            accept={acceptedDocumentTypes.join(',')}
                            disabled={uploading !== null}
                            onChange={(event) => {
                              void chooseFile(type.key, event.target.files?.[0]);
                              event.target.value = '';
                            }}
                          />
                        </label>
                      </Button>
                    </div>
                  );
                })}
              </CardContent>
            </>
          ) : null}

          {step === 'review' ? (
            <>
              <CardHeader>
                <CardTitle>Review and submit</CardTitle>
                <CardDescription>
                  Check everything once. After you submit, our team reviews it and emails you.
                </CardDescription>
              </CardHeader>
              <CardContent className="grid gap-4 text-sm md:grid-cols-2">
                <Summary title="Business" onEdit={() => setStep('business')}>
                  {draft.organization_name} · {draft.legal_name}
                  <br />
                  GSTIN <span className="font-mono">{draft.gst_number}</span>
                  {draft.pan ? (
                    <>
                      {' '}
                      · PAN <span className="font-mono">{draft.pan}</span>
                    </>
                  ) : null}
                  <br />
                  {draft.primary_email} · {draft.primary_phone}
                </Summary>
                <Summary title="Registered address" onEdit={() => setStep('address')}>
                  {[
                    draft.registered_address.line1,
                    draft.registered_address.line2,
                    draft.registered_address.city,
                    draft.registered_address.state,
                    draft.registered_address.pin,
                  ]
                    .filter(Boolean)
                    .join(', ')}
                </Summary>
                <Summary title="Authorised contact" onEdit={() => setStep('contact')}>
                  {draft.authorized_contact.name}
                  {draft.authorized_contact.designation
                    ? `, ${draft.authorized_contact.designation}`
                    : ''}
                  <br />
                  {draft.authorized_contact.email}
                </Summary>
                <Summary title="Dealership" onEdit={() => setStep('dealer')}>
                  {draft.dealer.oem}
                  {draft.dealer.dealer_code ? ` · ${draft.dealer.dealer_code}` : ''}
                  {draft.dealer.branch_count ? ` · ${draft.dealer.branch_count} showroom(s)` : ''}
                </Summary>
                <Summary
                  title="Documents"
                  onEdit={() => setStep('documents')}
                  className="md:col-span-2"
                >
                  {currentState.document_types
                    .filter((type) => documents[type.key])
                    .map((type) => type.label)
                    .join(', ') || 'None uploaded'}
                </Summary>
              </CardContent>
            </>
          ) : null}

          <div className="flex flex-col-reverse gap-3 border-t p-4 sm:flex-row sm:items-center sm:justify-between">
            <span className="text-xs text-muted-foreground">
              {saving
                ? 'Saving…'
                : savedAt
                  ? `Saved ${dateTime.format(new Date(savedAt))}`
                  : 'Not saved yet'}
            </span>
            <div className="flex gap-2">
              {stepIndex > 0 ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setProblems({});
                    setStep(onboardingSteps[stepIndex - 1]);
                  }}
                >
                  Back
                </Button>
              ) : null}
              {step === 'review' ? (
                <Button type="submit" disabled={submitting || saving || uploading !== null}>
                  {submitting ? (
                    <LoaderCircle className="size-4 animate-spin" />
                  ) : (
                    <CheckCircle2 className="size-4" />
                  )}
                  {submitting ? 'Submitting…' : 'Submit for review'}
                </Button>
              ) : (
                <Button type="submit" disabled={saving || uploading !== null}>
                  {saving ? <LoaderCircle className="size-4 animate-spin" /> : null}
                  Save and continue
                </Button>
              )}
            </div>
          </div>
        </Card>
      </form>
    </Shell>
  );
}

function Summary({
  title,
  onEdit,
  className,
  children,
}: {
  title: string;
  onEdit: () => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn('rounded-lg border p-4', className)}>
      <div className="mb-1 flex items-center justify-between">
        <p className="font-medium">{title}</p>
        <Button type="button" variant="link" size="sm" className="h-auto p-0" onClick={onEdit}>
          Edit
        </Button>
      </div>
      <p className="text-muted-foreground">{children}</p>
    </div>
  );
}
