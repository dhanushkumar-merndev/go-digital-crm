'use client';

import {
  ArrowLeft,
  Check,
  ChevronRight,
  Copy,
  ExternalLink,
  Loader2,
  Pencil,
  RefreshCw,
  Star,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';

const RATING_LABELS = ['Poor', 'Fair', 'Average', 'Good', 'Excellent'] as const;

export function StarPicker({
  rating,
  onChange,
  align = 'center',
}: {
  rating: number;
  onChange: (value: number) => void;
  align?: 'left' | 'center';
}) {
  return (
    <fieldset
      className={cn(
        'flex items-center gap-2.5 sm:gap-3',
        align === 'center' ? 'justify-center' : 'justify-start',
      )}
      aria-label="Rating out of five"
    >
      {[1, 2, 3, 4, 5].map((value) => {
        const active = value <= rating;
        return (
          <button
            key={value}
            type="button"
            aria-label={`${value} star${value === 1 ? '' : 's'}`}
            aria-pressed={rating === value}
            onClick={() => onChange(value)}
            className="rounded-lg p-1.5 transition-colors hover:bg-amber-50/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            <Star
              className={cn(
                'size-8 transition-colors sm:size-9',
                active ? 'fill-amber-400 text-amber-400' : 'text-slate-300 hover:text-amber-300',
              )}
            />
          </button>
        );
      })}
    </fieldset>
  );
}

export function RatingStep({
  rating,
  context,
  onChange,
  advanceKey,
  advanceMs,
  onNext,
}: {
  rating: number;
  context: string;
  onChange: (value: number) => void;
  /** Changes on each 4 or 5 star tap, restarting the line that fills before the next step. */
  advanceKey: number;
  advanceMs: number;
  onNext: () => void;
}) {
  const label = RATING_LABELS[rating - 1] ?? null;
  const automatic = rating >= 4;
  return (
    <div className="space-y-6 px-6 py-6 sm:px-7 sm:py-7">
      <div className="space-y-1.5 text-center">
        <p className="text-xs font-medium text-slate-500">{context}</p>
        <h1 className="text-xl font-semibold tracking-tight text-slate-900">
          How was your experience?
        </h1>
      </div>

      <div className="mx-auto w-fit space-y-2.5">
        <StarPicker rating={rating} onChange={onChange} align="center" />
        <div
          className={cn(
            'flex items-center text-xs',
            label ? 'justify-center' : 'justify-between px-1.5',
          )}
          role="status"
        >
          {label ? (
            <span className="font-medium text-slate-700">
              {rating} of 5 · {label}
              {automatic && advanceKey > 0 ? ' — continuing' : ''}
            </span>
          ) : (
            <>
              <span className="text-slate-400">1 · Poor</span>
              <span className="text-slate-400">5 · Excellent</span>
            </>
          )}
        </div>
      </div>

      {automatic && advanceKey > 0 ? (
        <div className="h-0.5 overflow-hidden rounded-full bg-slate-100" aria-hidden>
          <div
            key={advanceKey}
            className="review-advance-line h-full origin-left rounded-full bg-primary"
            style={{ animationDuration: `${advanceMs}ms` }}
          />
        </div>
      ) : null}

      {rating > 0 && (!automatic || advanceKey === 0) ? (
        <Button type="button" className="h-10 w-full rounded-lg font-medium" onClick={onNext}>
          Next
        </Button>
      ) : null}
    </div>
  );
}

/** The back link and small star indicator above every step after the rating. */
export function StepHeader({ rating, onBack }: { rating: number; onBack: () => void }) {
  return (
    <div className="mb-5 flex items-center justify-between gap-2">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-label="Back"
        onClick={onBack}
        className="-ml-2 h-8 gap-1.5 rounded-md px-2 text-xs font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-900"
      >
        <ArrowLeft className="size-3.5" aria-hidden />
        Back
      </Button>
      <span
        className="inline-flex items-center gap-0.5"
        role="img"
        aria-label={`${rating} out of 5 stars`}
      >
        {[1, 2, 3, 4, 5].map((value) => (
          <Star
            key={value}
            aria-hidden
            className={
              value <= rating ? 'size-3.5 fill-amber-400 text-amber-400' : 'size-3.5 text-slate-200'
            }
          />
        ))}
      </span>
    </div>
  );
}

function StepProgress({ step, count }: { step: number; count: number }) {
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-3 gap-1.5" aria-hidden>
        {[1, 2, 3].map((value) => (
          <span
            key={value}
            className={
              value <= step ? 'h-1 rounded-full bg-primary' : 'h-1 rounded-full bg-slate-100'
            }
          />
        ))}
      </div>
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="font-medium text-slate-400">Step {step} of 3</span>
        {count > 0 ? <span className="font-medium text-slate-700">{count} selected</span> : null}
      </div>
    </div>
  );
}

export function ChipStep({
  step,
  question,
  chips,
  selected,
  onToggle,
  children,
  action,
}: {
  step: number;
  question: string;
  chips: readonly string[];
  selected: string[];
  onToggle: (chip: string) => void;
  children?: ReactNode;
  action: ReactNode;
}) {
  return (
    <div className="space-y-5">
      <StepProgress step={step} count={selected.length} />
      <h1 className="text-lg font-semibold tracking-tight text-slate-900 sm:text-xl">{question}</h1>
      <div className="flex flex-wrap gap-2">
        {chips.map((chip) => {
          const active = selected.includes(chip);
          return (
            <button
              key={chip}
              type="button"
              aria-pressed={active}
              onClick={() => onToggle(chip)}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-[13px] font-medium transition-colors',
                active
                  ? 'border-primary bg-primary/8 text-primary'
                  : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300 hover:bg-slate-50',
              )}
            >
              {active ? <Check className="size-3.5 stroke-[2.25]" aria-hidden /> : null}
              {chip}
            </button>
          );
        })}
      </div>
      {children}
      {action}
    </div>
  );
}

export function ChooseStep({
  drafts,
  generating,
  status,
  generateLabel,
  generateDisabled,
  onGenerate,
  onChoose,
  onWriteOwn,
}: {
  drafts: string[];
  generating: boolean;
  status: string;
  generateLabel: string | null;
  generateDisabled: boolean;
  onGenerate: () => void;
  onChoose: (draft: string) => void;
  onWriteOwn: () => void;
}) {
  return (
    <div className="space-y-5">
      <div className="space-y-1">
        <h1 className="text-lg font-semibold tracking-tight text-slate-900 sm:text-xl">
          Choose your review
        </h1>
        <p className="text-sm text-slate-500">
          Select a draft to continue. You can edit any wording on the next step.
        </p>
      </div>

      {generating ? (
        <div className="space-y-2.5" role="status" aria-label="Writing your review">
          {[1, 2, 3].map((value) => (
            <div key={value} className="space-y-2 rounded-lg border border-slate-200 p-4">
              <Skeleton className="h-3.5 w-full" />
              <Skeleton className="h-3.5 w-4/5" />
            </div>
          ))}
        </div>
      ) : (
        <div className="space-y-2.5">
          {drafts.map((draft, index) => (
            <button
              key={draft}
              type="button"
              onClick={() => onChoose(draft)}
              className="group flex w-full items-start gap-3 rounded-lg border border-slate-200 bg-white p-3.5 text-left transition-colors hover:border-primary/70 hover:bg-slate-50/70 focus-visible:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/25"
            >
              <span
                aria-hidden
                className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full border border-slate-300 text-[11px] font-medium text-slate-500 transition-colors group-hover:border-primary group-hover:bg-primary group-hover:text-primary-foreground"
              >
                {index + 1}
              </span>
              <span className="min-w-0 flex-1 text-sm leading-relaxed text-slate-800">{draft}</span>
              <ChevronRight
                className="mt-0.5 size-4 shrink-0 text-slate-300 transition-colors group-hover:text-primary"
                aria-hidden
              />
            </button>
          ))}
        </div>
      )}

      {status ? (
        <p className="text-xs text-slate-500" role="status">
          {status}
        </p>
      ) : null}

      <div className="flex items-center justify-between gap-2 border-t border-slate-100 pt-3.5">
        {generateLabel ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-9 gap-1.5 rounded-lg border-slate-200 text-xs font-medium text-slate-700"
            disabled={generateDisabled}
            onClick={onGenerate}
          >
            {generating ? (
              <Loader2 className="size-3.5 animate-spin" aria-hidden />
            ) : (
              <RefreshCw className="size-3.5" aria-hidden />
            )}
            {generateLabel}
          </Button>
        ) : (
          <span />
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-9 gap-1.5 rounded-lg text-xs font-medium text-slate-600 hover:text-slate-900"
          onClick={onWriteOwn}
        >
          <Pencil className="size-3.5" aria-hidden />
          Write my own
        </Button>
      </div>
    </div>
  );
}

const GOOGLE_STEPS = (rating: number) => [
  { title: 'Tap "Find & review on Google" below', detail: 'Opens the showroom page on Google.' },
  {
    title: `Select your ${rating} stars`,
    detail: 'Tap "Write a review" if Google prompts you.',
  },
  {
    title: 'Paste your review and post',
    detail: 'Press and hold the review field, then tap Paste.',
  },
];

export function ReadyStep({
  rating,
  branch,
  review,
  editing,
  copy,
  submitting,
  failed,
  onReviewChange,
  onEdit,
  onCopy,
  onChooseAnother,
  onSubmit,
}: {
  rating: number;
  branch: string;
  review: string;
  editing: boolean;
  copy: 'copied' | 'failed' | null;
  submitting: boolean;
  failed: boolean;
  onReviewChange: (value: string) => void;
  onEdit: () => void;
  onCopy: () => void;
  onChooseAnother: () => void;
  onSubmit: () => void;
}) {
  const happy = rating >= 4;
  return (
    <div className="space-y-5">
      <div className="space-y-1">
        <h1 className="text-lg font-semibold tracking-tight text-slate-900 sm:text-xl">
          {happy ? 'Your review is ready' : 'Thanks for telling us'}
        </h1>
        <p className="text-sm text-slate-500">
          {happy
            ? 'Make any final edits below, then continue to Google to post.'
            : `We are sorry we let you down. Our customer relations team at ${branch} will call you to make it right.`}
        </p>
      </div>

      <div className="space-y-2.5 rounded-lg border border-slate-200 bg-slate-50/60 p-3.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-slate-500">Your review</span>
          {editing ? null : (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 gap-1 rounded-md px-2 text-xs font-medium text-slate-600 hover:text-slate-900"
              onClick={onEdit}
            >
              <Pencil className="size-3" aria-hidden />
              Edit
            </Button>
          )}
        </div>
        {editing ? (
          <Textarea
            rows={5}
            maxLength={4000}
            autoFocus
            value={review}
            onChange={(event) => onReviewChange(event.target.value)}
            className="rounded-md border-slate-200 bg-white text-sm leading-relaxed"
            placeholder={
              happy ? 'Write about your visit in your own words.' : 'Tell us what went wrong.'
            }
            aria-label="Your review"
          />
        ) : (
          <p className="rounded-md border border-slate-200/80 bg-white p-3 text-sm leading-relaxed whitespace-pre-wrap text-slate-800 select-all">
            {review}
          </p>
        )}
        <div className="flex items-center justify-between gap-2">
          <p
            className={cn(
              'text-xs',
              copy === 'copied' ? 'font-medium text-emerald-700' : 'text-slate-500',
            )}
            role="status"
          >
            {copy === 'copied'
              ? 'Copied to clipboard'
              : copy === 'failed'
                ? 'Press and hold your review to copy it.'
                : editing
                  ? `${review.length} / 4000`
                  : ''}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 gap-1.5 rounded-md border-slate-200 bg-white px-2.5 text-xs font-medium"
            disabled={!review.trim()}
            onClick={onCopy}
          >
            {copy === 'copied' ? (
              <Check className="size-3.5 text-emerald-600" aria-hidden />
            ) : (
              <Copy className="size-3.5" aria-hidden />
            )}
            Copy
          </Button>
        </div>
      </div>

      {happy ? (
        <ol className="space-y-2.5 rounded-lg border border-slate-200/80 bg-white p-3.5">
          {GOOGLE_STEPS(rating).map((step, index) => (
            <li key={step.title} className="flex items-start gap-2.5">
              <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-slate-100 text-[11px] font-semibold text-slate-700">
                {index + 1}
              </span>
              <span className="text-xs leading-relaxed">
                <span className="block font-medium text-slate-800">{step.title}</span>
                <span className="block text-slate-500">{step.detail}</span>
              </span>
            </li>
          ))}
        </ol>
      ) : null}

      {failed ? (
        <p className="text-center text-sm text-destructive">
          That could not be submitted. Please try again.
        </p>
      ) : null}

      <div className="space-y-1.5">
        <Button
          type="button"
          className="h-10 w-full rounded-lg font-medium"
          disabled={submitting}
          onClick={onSubmit}
        >
          {submitting ? 'Sending…' : happy ? 'Find & review on Google' : 'Send feedback'}
          {happy && !submitting ? <ExternalLink className="size-4" aria-hidden /> : null}
        </Button>
        <Button
          type="button"
          variant="ghost"
          className="h-9 w-full rounded-lg text-xs font-medium text-slate-500 hover:text-slate-900"
          disabled={submitting}
          onClick={onChooseAnother}
        >
          Choose a different review
        </Button>
      </div>
    </div>
  );
}
