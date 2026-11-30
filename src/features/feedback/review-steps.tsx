'use client';

import { cn } from '@/lib/utils';
import { ArrowLeft, Check, Copy, Loader2, Pencil, Sparkles, Star } from 'lucide-react';
import type { ReactNode } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';

const RATING_FACES = [
  { emoji: '😠', label: 'Terrible' },
  { emoji: '🙁', label: 'Poor' },
  { emoji: '😐', label: 'Average' },
  { emoji: '🙂', label: 'Good' },
  { emoji: '🤩', label: 'Excellent' },
];

export function StarPicker({
  rating,
  onChange,
}: {
  rating: number;
  onChange: (value: number) => void;
}) {
  return (
    <fieldset className="flex justify-center gap-1.5" aria-label="Rating out of five">
      {[1, 2, 3, 4, 5].map((value) => (
        <button
          key={value}
          type="button"
          aria-label={`${value} star${value === 1 ? '' : 's'}`}
          aria-pressed={rating === value}
          onClick={() => onChange(value)}
          className="rounded-md p-1 transition-transform hover:scale-110"
        >
          <Star
            className={
              value <= rating
                ? 'size-9 fill-amber-400 text-amber-400'
                : 'size-9 text-muted-foreground/40'
            }
          />
        </button>
      ))}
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
  const face = RATING_FACES[rating - 1];
  const automatic = rating >= 4;
  return (
    <div className="space-y-4 px-6 pt-4 pb-8 text-center">
      <div
        className={cn(
          'h-1 overflow-hidden rounded-full',
          automatic && advanceKey > 0 && 'bg-muted',
        )}
        aria-hidden
      >
        {automatic && advanceKey > 0 ? (
          <div
            key={advanceKey}
            className="review-advance-line h-full origin-left rounded-full bg-primary"
            style={{ animationDuration: `${advanceMs}ms` }}
          />
        ) : null}
      </div>
      <div className="grid h-20 place-items-center" aria-hidden>
        {face ? (
          <span className="text-6xl leading-none">{face.emoji}</span>
        ) : (
          <Star className="size-16 fill-amber-400 text-amber-400" />
        )}
      </div>
      <div className="space-y-1">
        <h1 className="text-xl font-semibold">{face?.label ?? 'How was your experience?'}</h1>
        <p className="text-sm text-muted-foreground">Tap a star to rate your visit</p>
        <p className="text-xs text-muted-foreground">{context}</p>
      </div>
      <StarPicker rating={rating} onChange={onChange} />
      {face ? (
        <Badge variant="outline" role="status">
          {face.label} — {rating} star{rating === 1 ? '' : 's'}
        </Badge>
      ) : null}
      {rating > 0 && (!automatic || advanceKey === 0) ? (
        <Button type="button" className="w-full" onClick={onNext}>
          Next
        </Button>
      ) : null}
    </div>
  );
}

/** The back arrow and small star row above every step after the rating. */
export function StepHeader({ rating, onBack }: { rating: number; onBack: () => void }) {
  return (
    <div className="flex items-center gap-2">
      <Button type="button" variant="ghost" size="icon" aria-label="Back" onClick={onBack}>
        <ArrowLeft className="size-4" aria-hidden />
      </Button>
      <span className="flex gap-0.5" role="img" aria-label={`${rating} out of 5 stars`}>
        {[1, 2, 3, 4, 5].map((value) => (
          <Star
            key={value}
            aria-hidden
            className={
              value <= rating
                ? 'size-4 fill-amber-400 text-amber-400'
                : 'size-4 text-muted-foreground/40'
            }
          />
        ))}
      </span>
    </div>
  );
}

/** Steps 1 to 3 of the rating, chips and own-words part of the form. */
function StepProgress({ step }: { step: number }) {
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-3 gap-1.5" aria-hidden>
        {[1, 2, 3].map((value) => (
          <span
            key={value}
            className={value <= step ? 'h-1 rounded-full bg-primary' : 'h-1 rounded-full bg-muted'}
          />
        ))}
      </div>
      <p className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
        Step {step} of 3
      </p>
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
    <div className="space-y-4">
      <StepProgress step={step} />
      <h1 className="text-lg font-semibold">{question}</h1>
      <div className="flex flex-wrap gap-2">
        {chips.map((chip) => {
          const active = selected.includes(chip);
          return (
            <button
              key={chip}
              type="button"
              aria-pressed={active}
              onClick={() => onToggle(chip)}
              className={
                active
                  ? 'inline-flex items-center gap-1 rounded-full border border-primary bg-primary/10 px-3.5 py-2 text-sm font-medium text-primary'
                  : 'inline-flex items-center gap-1 rounded-full border px-3.5 py-2 text-sm hover:border-primary/50'
              }
            >
              {active ? <Check className="size-3.5" aria-hidden /> : null}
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
    <div className="space-y-4">
      <div className="space-y-1">
        <h1 className="text-lg font-semibold">Choose your review</h1>
        <p className="text-sm text-muted-foreground">
          Tap the one that sounds most like you. We copy it, and you can change it next.
        </p>
      </div>
      {generating ? (
        <div className="space-y-3" role="status" aria-label="Writing your review">
          {[1, 2, 3].map((value) => (
            <Skeleton key={value} className="h-28 w-full rounded-lg" />
          ))}
        </div>
      ) : (
        <div className="space-y-3">
          {drafts.map((draft, index) => (
            <button
              key={draft}
              type="button"
              onClick={() => onChoose(draft)}
              className="w-full space-y-2 rounded-lg border p-4 text-left text-sm transition-colors hover:border-primary/50 focus-visible:border-primary"
            >
              <span className="flex items-center justify-between gap-2 text-xs font-medium">
                <span className="tracking-wide text-muted-foreground uppercase">
                  Option {index + 1}
                </span>
                <span className="text-primary">Use this review</span>
              </span>
              <span className="block leading-relaxed">{draft}</span>
            </button>
          ))}
        </div>
      )}
      <p className="text-xs text-muted-foreground" role="status">
        {status}
      </p>
      <div className="flex flex-wrap gap-2">
        {generateLabel ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={generateDisabled}
            onClick={onGenerate}
          >
            {generating ? (
              <Loader2 className="size-4 animate-spin" aria-hidden />
            ) : (
              <Sparkles className="size-4" aria-hidden />
            )}
            {generateLabel}
          </Button>
        ) : null}
        <Button type="button" variant="ghost" size="sm" onClick={onWriteOwn}>
          <Pencil className="size-4" aria-hidden /> Write my own
        </Button>
      </div>
    </div>
  );
}

const GOOGLE_STEPS = (rating: number) => [
  { title: 'Tap "Find & review on Google" below', detail: 'It opens the showroom on Google.' },
  {
    title: `Select your ${rating} stars`,
    detail: 'Tap "Write a review" first if Google asks you to.',
  },
  {
    title: 'Paste your review and post it',
    detail: 'Press and hold the review box, then tap Paste.',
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
    <div className="space-y-4">
      <div className="space-y-1">
        <h1 className="text-lg font-semibold">
          {happy ? 'Your review is ready' : 'Thanks for telling us'}
        </h1>
        <p className="text-sm text-muted-foreground">
          {happy
            ? 'Check it reads the way you want, then post it on Google.'
            : `We are sorry we let you down. Our customer relations team at ${branch} will call you to make it right.`}
        </p>
      </div>
      <div className="space-y-3 rounded-lg border p-4">
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
            Your review
          </p>
          {editing ? null : (
            <Button type="button" variant="ghost" size="sm" onClick={onEdit}>
              <Pencil className="size-3.5" aria-hidden /> Edit
            </Button>
          )}
        </div>
        {editing ? (
          <Textarea
            rows={6}
            maxLength={4000}
            autoFocus
            value={review}
            onChange={(event) => onReviewChange(event.target.value)}
            placeholder={
              happy ? 'Write about your visit in your own words.' : 'Tell us what went wrong.'
            }
            aria-label="Your review"
          />
        ) : (
          <p className="text-sm leading-relaxed whitespace-pre-wrap select-all">{review}</p>
        )}
        <div className="flex items-center justify-between gap-2 border-t pt-3">
          <p className="text-xs text-muted-foreground" role="status">
            {copy === 'copied'
              ? 'Copied'
              : copy === 'failed'
                ? 'Press and hold your review to copy it.'
                : ''}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!review.trim()}
            onClick={onCopy}
          >
            {copy === 'copied' ? (
              <Check className="size-3.5" aria-hidden />
            ) : (
              <Copy className="size-3.5" aria-hidden />
            )}
            Copy
          </Button>
        </div>
      </div>
      {happy ? (
        <ol className="space-y-3 rounded-lg bg-muted/40 p-4">
          {GOOGLE_STEPS(rating).map((step, index) => (
            <li key={step.title} className="flex gap-3">
              <span className="grid size-6 shrink-0 place-items-center rounded-full bg-primary text-xs font-semibold text-primary-foreground">
                {index + 1}
              </span>
              <span className="text-sm">
                <span className="block font-medium">{step.title}</span>
                <span className="block text-xs text-muted-foreground">{step.detail}</span>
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
      <div className="space-y-2">
        <Button type="button" className="w-full" disabled={submitting} onClick={onSubmit}>
          {submitting ? 'Sending…' : happy ? 'Find & review on Google' : 'Send feedback'}
        </Button>
        <Button
          type="button"
          variant="ghost"
          className="w-full"
          disabled={submitting}
          onClick={onChooseAnother}
        >
          Choose a different review
        </Button>
      </div>
    </div>
  );
}
