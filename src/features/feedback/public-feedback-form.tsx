'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import { CheckCircle2, ExternalLink, Loader2 } from 'lucide-react';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Textarea } from '@/components/ui/textarea';
import {
  fetchPublicFeedbackForm,
  fetchPublicFeedbackLogo,
  rephrasePublicReview,
  ReviewRephraseError,
  submitPublicFeedback,
  submitPublicFeedbackReview,
  type PublicFeedbackForm as OpenFeedbackForm,
  type PublicFeedbackResult,
} from './public-feedback-api';
import { composeReview } from './compose-review';
import { availableChips, REVIEW_CHIPS } from './review-chips';
import {
  ChipStep,
  ChooseStep,
  RatingStep,
  ReadyStep,
  StarPicker,
  StepHeader,
} from './review-steps';

type Branding = { color: string | null; logoUrl: string | null; name: string | null };

/** Dark text on a light brand colour, white on a dark one (WCAG relative luminance). */
function readableForeground(hex: string) {
  const channel = (offset: number) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
  return luminance > 0.4 ? '#0f172a' : '#ffffff';
}

function Shell({ branding, children }: { branding?: Branding; children: React.ReactNode }) {
  // The branch colour replaces the CRM primary for this page only, the same way
  // .auth-page-content re-themes the sign-in pages.
  const style = branding?.color
    ? ({
        '--primary': branding.color,
        '--primary-foreground': readableForeground(branding.color),
        '--ring': branding.color,
      } as CSSProperties)
    : undefined;
  const initials = branding?.name
    ? branding.name
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2)
        .map((word) => word[0]?.toUpperCase())
        .join('')
    : null;
  return (
    <main
      className="flex min-h-dvh flex-col items-center justify-center bg-[#f8fafc] px-4 py-8"
      style={style}
    >
      <Card className="w-full max-w-[460px] gap-0 rounded-xl border-slate-200 bg-white py-0 shadow-xs">
        {branding?.logoUrl || branding?.name ? (
          <div className="flex items-center gap-3 border-b border-slate-100 px-6 py-4 sm:px-7">
            {branding.logoUrl ? (
              /* eslint-disable-next-line @next/next/no-img-element -- short-lived presigned URL */
              <img
                src={branding.logoUrl}
                alt={branding.name ? `${branding.name} logo` : 'Showroom logo'}
                className="h-8 w-auto max-w-[140px] shrink-0 object-contain"
              />
            ) : initials ? (
              <span
                aria-hidden
                className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary text-xs font-semibold tracking-wide text-primary-foreground"
              >
                {initials}
              </span>
            ) : null}
            {branding.name ? (
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-slate-900">{branding.name}</p>
                <p className="text-xs text-slate-500">Customer feedback</p>
              </div>
            ) : null}
          </div>
        ) : null}
        {children}
      </Card>
    </main>
  );
}

function Message({ branding, title, body }: { branding?: Branding; title: string; body: string }) {
  return (
    <Shell branding={branding}>
      <CardContent className="space-y-1.5 px-6 py-8 sm:px-7">
        <p className="text-base font-semibold text-slate-900">{title}</p>
        <p className="text-sm leading-relaxed text-slate-600">{body}</p>
      </CardContent>
    </Shell>
  );
}

function ThankYou({
  branding,
  branch,
  result,
  comment,
}: {
  branding: Branding;
  branch: string;
  result: Extract<PublicFeedbackResult, { status: 'RECORDED' }>;
  comment: string;
}) {
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle');
  return (
    <Shell branding={branding}>
      <CardContent className="space-y-5 px-6 py-6 sm:px-7 sm:py-7">
        <div className="flex items-start gap-3">
          <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-full bg-emerald-50 text-emerald-600">
            <CheckCircle2 className="size-4" aria-hidden />
          </span>
          <div className="space-y-1">
            <p className="text-lg font-semibold tracking-tight text-slate-900">
              Thank you for your feedback
            </p>
            <p className="text-sm leading-relaxed text-slate-600">
              {result.rating >= 4
                ? 'We are glad the experience went well.'
                : `We are sorry we let you down. Our customer relations team at ${branch} will call you shortly to make it right.`}
            </p>
          </div>
        </div>
        {/* Offered on every rating. Showing it only to happy customers is
            review gating, which Google's review policy prohibits. */}
        {result.review_url ? (
          <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50/70 p-4">
            {comment ? (
              <>
                <p className="text-xs font-medium text-slate-600">
                  Your comment, which we copy for you so you can paste it on Google:
                </p>
                <blockquote className="max-h-40 overflow-y-auto rounded-md border border-slate-200 bg-white p-3 text-sm leading-relaxed whitespace-pre-wrap text-slate-700 select-all">
                  {comment}
                </blockquote>
              </>
            ) : null}
            <Button asChild className="h-10 w-full rounded-lg font-medium">
              {/* A real link, so the new tab opens inside the tap and is never
                  popup-blocked; the copy starts in the same gesture. */}
              <a
                href={result.review_url}
                target="_blank"
                rel="noreferrer noopener"
                onClick={() => {
                  if (!comment) return;
                  if (!navigator.clipboard) {
                    setCopy('failed');
                    return;
                  }
                  navigator.clipboard.writeText(comment).then(
                    () => setCopy('copied'),
                    () => setCopy('failed'),
                  );
                }}
              >
                Share your experience on Google
                <ExternalLink className="size-4" aria-hidden />
              </a>
            </Button>
            {copy === 'copied' ? (
              <p className="text-center text-xs font-medium text-emerald-700" role="status">
                Comment copied. On Google, tap the review box and paste it.
              </p>
            ) : copy === 'failed' ? (
              <p className="text-center text-xs text-slate-600" role="status">
                Copying did not work on this device. Press and hold your comment above to copy it.
              </p>
            ) : null}
          </div>
        ) : null}
      </CardContent>
    </Shell>
  );
}

/** Copies the review and opens Google. Shown briefly so the customer knows to paste. */
function OpeningGoogle({
  branding,
  reviewUrl,
  review,
  copied,
}: {
  branding: Branding;
  reviewUrl: string;
  review: string;
  copied: boolean | null;
}) {
  useEffect(() => {
    const timer = window.setTimeout(() => window.location.assign(reviewUrl), 1800);
    return () => window.clearTimeout(timer);
  }, [reviewUrl]);
  return (
    <Shell branding={branding}>
      <CardContent className="space-y-5 px-6 py-6 sm:px-7 sm:py-7">
        <div className="flex items-start gap-3">
          <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-full bg-primary/10 text-primary">
            <Loader2 className="size-4 animate-spin" aria-hidden />
          </span>
          <div className="space-y-1">
            <p className="text-lg font-semibold tracking-tight text-slate-900">
              Thank you! Opening Google…
            </p>
            <p className="text-sm leading-relaxed text-slate-600" role="status">
              {copied === false
                ? 'Copying did not work on this device. Press and hold your review below to copy it, then paste it on Google.'
                : review
                  ? 'Your review is copied. On Google, tap the stars, then paste your review and post it.'
                  : 'Tap the stars on Google and share a few words.'}
            </p>
          </div>
        </div>
        {review ? (
          <blockquote className="max-h-40 overflow-y-auto rounded-lg border border-slate-200 bg-slate-50/70 p-3.5 text-sm leading-relaxed whitespace-pre-wrap text-slate-700 select-all">
            {review}
          </blockquote>
        ) : null}
        <Button asChild className="h-10 w-full rounded-lg font-medium">
          <a href={reviewUrl} rel="noreferrer noopener">
            Open Google now
            <ExternalLink className="size-4" aria-hidden />
          </a>
        </Button>
      </CardContent>
    </Shell>
  );
}

// Mirrors begin_public_review_rephrase: 10 AI writes, then a 10-minute pause.
const ROUND_SIZE = 10;
const PAUSE_MS = 10 * 60_000;

function countdown(ms: number) {
  const seconds = Math.ceil(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

type OpenForm = Extract<OpenFeedbackForm, { status: 'OPEN' }>;
type ReviewStep = 'rating' | 'chips' | 'details' | 'choose' | 'ready';
/** How long a 4 or 5 star rating shows before the next step opens on its own. */
const ADVANCE_MS = 1200;

/** The rating-and-comment form, for a link that offers no review keywords. */
function PlainFeedback({
  token,
  branding,
  open,
}: {
  token: string;
  branding: Branding;
  open: OpenForm;
}) {
  const [rating, setRating] = useState(0);
  const [comment, setComment] = useState('');
  const [done, setDone] = useState<PublicFeedbackResult | null>(null);
  const submit = useMutation({
    mutationFn: () => submitPublicFeedback({ token, rating, comments: comment.trim() }),
    onSuccess: setDone,
  });
  if (done?.status === 'RECORDED')
    return (
      <ThankYou branding={branding} branch={open.branch} result={done} comment={comment.trim()} />
    );
  return (
    <Shell branding={branding}>
      <CardHeader className="px-6 pt-6 pb-2 sm:px-7">
        <CardDescription className="text-xs font-medium text-slate-500">
          {open.branch}
          {open.sender_first_name ? ` · with ${open.sender_first_name}` : ''}
        </CardDescription>
        <CardTitle className="text-xl font-semibold tracking-tight text-slate-900">
          How was your experience?
        </CardTitle>
      </CardHeader>
      <CardContent className="px-6 pb-6 sm:px-7 sm:pb-7">
        <form
          className="space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            if (rating) submit.mutate();
          }}
        >
          <StarPicker rating={rating} onChange={setRating} align="center" />
          <label className="grid gap-1.5 text-sm font-medium text-slate-800">
            Anything you would like to tell us?
            <Textarea
              name="comments"
              rows={4}
              maxLength={4000}
              value={comment}
              onChange={(event) => setComment(event.target.value)}
              className="rounded-lg border-slate-200 bg-white text-sm font-normal text-slate-900"
              placeholder="Optional"
            />
          </label>
          {submit.isError ? (
            <p className="text-center text-sm text-destructive">
              That could not be submitted. Please try again.
            </p>
          ) : null}
          <Button
            className="h-10 w-full rounded-lg font-medium"
            disabled={!rating || submit.isPending}
          >
            {submit.isPending ? 'Sending…' : 'Submit feedback'}
          </Button>
        </form>
      </CardContent>
    </Shell>
  );
}

/**
 * Stars, chips, the customer's own words, a choice of drafts and a ready screen.
 * Every rating walks the same steps. Nothing is saved until the last button:
 * the token is single use, so saving earlier would end Edit and "Choose a
 * different review".
 */
function ReviewFlow({
  token,
  branding,
  open,
}: {
  token: string;
  branding: Branding;
  open: OpenForm;
}) {
  const [step, setStep] = useState<ReviewStep>('rating');
  const [rating, setRating] = useState(0);
  const [keywords, setKeywords] = useState<string[]>([]);
  const [notes, setNotes] = useState('');
  const [drafts, setDrafts] = useState<string[]>([]);
  // What the current drafts were written from, so going back and forward
  // without changing anything spends no generation.
  const [draftsFor, setDraftsFor] = useState<string | null>(null);
  const [review, setReview] = useState('');
  const [editing, setEditing] = useState(false);
  const [copy, setCopy] = useState<'copied' | 'failed' | null>(null);
  const [aiRemaining, setAiRemaining] = useState<number | null>(null);
  const [roundRemaining, setRoundRemaining] = useState<number | null>(null);
  const [lockedUntil, setLockedUntil] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [done, setDone] = useState<PublicFeedbackResult | null>(null);
  const advance = useRef<number | undefined>(undefined);
  const [advanceKey, setAdvanceKey] = useState(0);
  useEffect(() => () => window.clearTimeout(advance.current), []);

  const happy = rating >= 4;
  const submit = useMutation({
    mutationFn: (input: { rating: number; review: string; keywords: string[] }) =>
      submitPublicFeedbackReview({ token, ...input }),
    onSuccess: setDone,
  });
  // AI writes left on this lead's link; 0 when the dealership has no AI at all.
  const aiLeft = open.ai_available ? (aiRemaining ?? open.ai_remaining) : 0;
  const lockedAt = lockedUntil ?? open.ai_locked_until;
  const pausedMs = lockedAt ? Math.max(Date.parse(lockedAt) - now, 0) : 0;
  useEffect(() => {
    if (!pausedMs) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [pausedMs]);

  const inputKey = JSON.stringify({ rating, keywords, notes: notes.trim() });
  const canGenerate = keywords.length > 0 || notes.trim().length > 0;
  const rephrase = useMutation({
    // Always ends with something to pick: the AI drafts when this tenant has AI
    // and the link has writes left, otherwise (or if the AI call fails) one
    // composed locally from the customer's own words and keywords.
    mutationFn: async (): Promise<{ list: string[]; usedAi: boolean }> => {
      const trimmed = notes.trim().slice(0, 1500);
      if (aiLeft > 0 && pausedMs === 0) {
        try {
          return {
            list: await rephrasePublicReview({ token, rating, keywords, notes: trimmed }),
            usedAi: true,
          };
        } catch (error) {
          const code = error instanceof ReviewRephraseError ? error.code : null;
          if (code === 'REPHRASE_LIMIT_REACHED') setAiRemaining(0);
          if (code === 'REPHRASE_COOLDOWN') {
            const until = error instanceof ReviewRephraseError ? error.lockedUntil : null;
            setLockedUntil(until ?? new Date(Date.now() + PAUSE_MS).toISOString());
            setNow(Date.now());
          }
          // Drafts already on screen stay; a first try still gets one to pick.
          if (drafts.length && (code === 'REPHRASE_LIMIT_REACHED' || code === 'REPHRASE_COOLDOWN'))
            throw error;
        }
      }
      return {
        list: [
          composeReview({
            rating,
            keywords,
            notes: trimmed,
            branch: open.branch,
            sender: open.sender_first_name,
          }),
        ],
        usedAi: false,
      };
    },
    onSuccess: ({ list, usedAi }) => {
      setDrafts(list);
      setDraftsFor(inputKey);
      if (!usedAi) return;
      const total = Math.max(aiLeft - 1, 0);
      const round = (roundRemaining ?? open.ai_round_remaining ?? ROUND_SIZE) - 1;
      setAiRemaining(total);
      if (round <= 0 && total > 0) {
        // The 10th of a round: the server has paused this link for 10 minutes.
        setLockedUntil(new Date(Date.now() + PAUSE_MS).toISOString());
        setNow(Date.now());
        setRoundRemaining(ROUND_SIZE);
      } else setRoundRemaining(round);
    },
  });

  const copyReview = (text: string) => {
    // Browsers only allow clipboard writes inside a tap.
    if (!navigator.clipboard) {
      setCopy('failed');
      return;
    }
    navigator.clipboard.writeText(text).then(
      () => setCopy('copied'),
      () => setCopy('failed'),
    );
  };
  const chooseRating = (value: number) => {
    // Crossing between the happy and unhappy chips: a hidden pick must not be sent.
    if (rating > 0 && value >= 4 !== happy) setKeywords([]);
    setRating(value);
    window.clearTimeout(advance.current);
    // 4 or 5 stars move on by themselves once the line at the top fills; 3 or fewer wait
    // for Next, so an unhappy customer is not rushed past their rating.
    if (value >= 4) {
      setAdvanceKey((key) => key + 1);
      advance.current = window.setTimeout(() => setStep('chips'), ADVANCE_MS);
    }
  };
  const toggleKeyword = (keyword: string) =>
    setKeywords((current) =>
      current.includes(keyword)
        ? current.filter((value) => value !== keyword)
        : [...current, keyword],
    );
  const writeOwn = () => {
    setReview(notes.trim());
    setCopy(null);
    setEditing(true);
    setStep('ready');
  };
  const continueToDrafts = () => {
    if (!canGenerate) {
      writeOwn();
      return;
    }
    setStep('choose');
    if (draftsFor !== inputKey) rephrase.mutate();
  };

  const submittedReview = submit.variables?.review.trim() ?? '';
  // A happy customer goes straight to Google with the review on the clipboard.
  // A lower rating stays with the care team first; ThankYou still offers the
  // Google link, because withholding it is review gating (Google policy).
  if (done?.status === 'RECORDED' && done.review_url && done.rating >= 4)
    return (
      <OpeningGoogle
        branding={branding}
        reviewUrl={done.review_url}
        review={submittedReview}
        copied={copy === null ? null : copy === 'copied'}
      />
    );
  if (done?.status === 'RECORDED')
    return (
      <ThankYou branding={branding} branch={open.branch} result={done} comment={submittedReview} />
    );
  if (done?.status === 'EXPIRED')
    return (
      <Message
        branding={branding}
        title="This link has expired"
        body="Ask the showroom to send a new feedback link."
      />
    );
  if (done)
    return (
      <Message
        branding={branding}
        title="Thank you"
        body="Your feedback has already been received."
      />
    );

  if (step === 'rating')
    return (
      <Shell branding={branding}>
        <RatingStep
          rating={rating}
          context={`${open.branch}${open.sender_first_name ? ` · with ${open.sender_first_name}` : ''}`}
          onChange={chooseRating}
          advanceKey={advanceKey}
          advanceMs={ADVANCE_MS}
          onNext={() => setStep('chips')}
        />
      </Shell>
    );

  const praiseChips = availableChips(
    [...REVIEW_CHIPS.experience, ...REVIEW_CHIPS.highlights],
    open.keywords,
  );
  // All 30 AI writes on this link are spent: generating is over for good. (A
  // form from before the rounds migration has no round field.)
  const aiUsedUp =
    aiRemaining === 0 || (open.ai_round_remaining != null && open.ai_remaining === 0);
  const generateBlocked = aiUsedUp || pausedMs > 0;
  const nextLabel = (picked: boolean) => (picked ? 'Next' : 'Skip');
  const back: Record<Exclude<ReviewStep, 'rating'>, ReviewStep> = {
    chips: 'rating',
    details: 'chips',
    choose: 'details',
    ready: drafts.length ? 'choose' : 'details',
  };

  return (
    <Shell branding={branding}>
      <CardContent className="px-6 py-6 sm:px-7 sm:py-7">
        <StepHeader
          rating={rating}
          onBack={() => {
            setEditing(false);
            // Back on the stars nothing moves on until the customer taps again.
            if (back[step] === 'rating') setAdvanceKey(0);
            setStep(back[step]);
          }}
        />
        {step === 'chips' ? (
          <ChipStep
            step={2}
            question={happy ? 'What did you enjoy most?' : 'What could have been better?'}
            chips={
              happy
                ? availableChips(REVIEW_CHIPS.experience, open.keywords)
                : availableChips(REVIEW_CHIPS.improvements, open.keywords)
            }
            selected={keywords}
            onToggle={toggleKeyword}
            action={
              <Button
                type="button"
                className="h-10 w-full rounded-lg font-medium"
                onClick={() => setStep('details')}
              >
                {nextLabel(keywords.length > 0)}
              </Button>
            }
          />
        ) : step === 'details' ? (
          <ChipStep
            step={3}
            question={happy ? 'Any specific highlight?' : 'Anything that went well?'}
            chips={happy ? availableChips(REVIEW_CHIPS.highlights, open.keywords) : praiseChips}
            selected={keywords}
            onToggle={toggleKeyword}
            action={
              <Button
                type="button"
                className="h-10 w-full rounded-lg font-medium"
                onClick={continueToDrafts}
              >
                {canGenerate ? 'Continue' : 'Write my own review'}
              </Button>
            }
          >
            <label className="grid gap-1.5 text-sm font-medium text-slate-800">
              {happy ? 'Add a few words of your own (optional)' : 'Tell us what happened'}
              <Textarea
                rows={3}
                maxLength={1500}
                value={notes}
                onChange={(event) => setNotes(event.target.value)}
                className="rounded-lg border-slate-200 bg-white text-sm font-normal text-slate-900"
                placeholder={
                  happy
                    ? 'Share any details in your own words.'
                    : 'What went wrong? Our team will call you.'
                }
              />
            </label>
          </ChipStep>
        ) : step === 'choose' ? (
          <ChooseStep
            drafts={drafts}
            generating={rephrase.isPending}
            status={
              aiUsedUp
                ? 'You have used all writing drafts for this link. Pick one above or write your own.'
                : pausedMs > 0
                  ? 'You have refreshed 10 times in a row. More drafts are available when the timer ends.'
                  : rephrase.isError
                    ? rephrase.error.message
                    : 'Prepared from the highlights and notes you selected.'
            }
            generateLabel={
              aiLeft > 0
                ? pausedMs > 0
                  ? `Refresh in ${countdown(pausedMs)}`
                  : 'Refresh options'
                : null
            }
            generateDisabled={rephrase.isPending || generateBlocked}
            onGenerate={() => rephrase.mutate()}
            onChoose={(draft) => {
              setReview(draft);
              setEditing(false);
              setCopy(null);
              copyReview(draft);
              setStep('ready');
            }}
            onWriteOwn={writeOwn}
          />
        ) : (
          <ReadyStep
            rating={rating}
            branch={open.branch}
            review={review}
            editing={editing}
            copy={copy}
            submitting={submit.isPending}
            failed={submit.isError}
            onReviewChange={(value) => {
              setReview(value);
              setCopy(null);
            }}
            onEdit={() => setEditing(true)}
            onCopy={() => copyReview(review)}
            onChooseAnother={() => {
              setEditing(false);
              setStep(back.ready);
            }}
            onSubmit={() => {
              const text = review.trim();
              // Started inside the tap; the Google page opens after the save returns.
              if (happy && text) copyReview(text);
              submit.mutate({ rating, review: text, keywords });
            }}
          />
        )}
      </CardContent>
    </Shell>
  );
}

export function PublicFeedbackForm({ token }: { token: string }) {
  const form = useQuery({
    queryKey: ['public-feedback-form', token],
    queryFn: () => fetchPublicFeedbackForm(token),
    retry: false,
    // Submitting spends the token, so a refetch would call the thank-you page invalid.
    refetchOnReconnect: false,
  });
  const open = form.data?.status === 'OPEN' ? form.data : null;
  // Loaded while the token is live; submission spends it. The page renders
  // without the logo while it loads or if it fails.
  const logo = useQuery({
    queryKey: ['public-feedback-logo', token],
    queryFn: () => fetchPublicFeedbackLogo(token),
    enabled: Boolean(open?.has_logo),
    retry: false,
    staleTime: 9 * 60_000,
  });

  if (form.isPending) return <Message title="Loading" body="One moment." />;
  if (form.isError || form.data.status === 'INVALID')
    return (
      // A link is spent once the customer submits, so this also greets a customer who
      // reopens their own link after sending feedback.
      <Message
        title="This link is no longer active"
        body="If you have already shared your feedback, thank you. Otherwise, please use the most recent link sent to you, or contact the showroom."
      />
    );
  if (form.data.status === 'EXPIRED')
    return (
      <Message title="This link has expired" body="Ask the showroom to send a new feedback link." />
    );
  if (form.data.status === 'ALREADY_SUBMITTED')
    return <Message title="Thank you" body="Your feedback has already been received." />;

  const branding: Branding = {
    color: form.data.brand_color,
    logoUrl: logo.data ?? null,
    name: form.data.organization,
  };
  return form.data.keywords.length ? (
    <ReviewFlow token={token} branding={branding} open={form.data} />
  ) : (
    <PlainFeedback token={token} branding={branding} open={form.data} />
  );
}
