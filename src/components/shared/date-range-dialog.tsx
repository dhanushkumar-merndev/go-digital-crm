'use client';

import { CalendarDays, ChevronDown, X } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { parseYearMonth, RangeCalendar } from '@/components/ui/calendar';
import { istToday } from '@/components/ui/day-picker';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { cn } from '@/lib/utils';

export type DateRangeValue = { from: string; to: string };
/** A ready-made range a page offers on top of, or instead of, the default offsets. */
export type DateRangeChoice = { label: string; from: string; to: string };

type DateRangePreset = {
  label: string;
  /** Days from today, in the app's operating timezone; negative is the past. */
  fromOffset: number;
  toOffset: number;
};

// Laid out as a timeline with today in the middle: what was missed on the left,
// what is coming on the right.
const presets: DateRangePreset[] = [
  { label: 'Last 7 days', fromOffset: -6, toOffset: 0 },
  { label: 'Yesterday', fromOffset: -1, toOffset: -1 },
  { label: 'Today', fromOffset: 0, toOffset: 0 },
  { label: 'Tomorrow', fromOffset: 1, toOffset: 1 },
  { label: 'Next 7 days', fromOffset: 0, toOffset: 6 },
];

// For a date that cannot be in the future, such as when a lead was created.
const pastPresets: DateRangePreset[] = [
  { label: 'Last 30 days', fromOffset: -29, toOffset: 0 },
  { label: 'Last 7 days', fromOffset: -6, toOffset: 0 },
  { label: 'Yesterday', fromOffset: -1, toOffset: -1 },
  { label: 'Today', fromOffset: 0, toOffset: 0 },
];

const DAY_MS = 86_400_000;
const dayFormat = new Intl.DateTimeFormat('en-IN', {
  day: '2-digit',
  month: 'short',
  timeZone: 'UTC',
});
const fullDayFormat = new Intl.DateTimeFormat('en-IN', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});

// Noon UTC keeps the calendar day stable whatever the browser's timezone.
function asDate(day: string) {
  return new Date(`${day}T12:00:00Z`);
}

function shiftDay(day: string, offset: number) {
  const date = asDate(day);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

function rangeSummary(from: string, to: string) {
  if (from && to) {
    const days = Math.round((asDate(to).getTime() - asDate(from).getTime()) / DAY_MS) + 1;
    return from === to
      ? `${dayFormat.format(asDate(from))} · 1 day`
      : `${dayFormat.format(asDate(from))} – ${dayFormat.format(asDate(to))} · ${days} days`;
  }
  if (from) return `${dayFormat.format(asDate(from))} onwards`;
  if (to) return `Up to ${dayFormat.format(asDate(to))}`;
  return 'Leave one side empty for an open-ended range.';
}

function DateRangeForm({
  value,
  pastOnly,
  choices,
  clearable,
  onApply,
  onCancel,
}: {
  value: DateRangeValue;
  pastOnly: boolean;
  choices?: DateRangeChoice[];
  clearable: boolean;
  onApply: (range: DateRangeValue) => void;
  onCancel: () => void;
}) {
  const [draftFrom, setDraftFrom] = useState(value.from);
  const [draftTo, setDraftTo] = useState(value.to);
  const [activeTarget, setActiveTarget] = useState<'from' | 'to'>(() =>
    value.from && !value.to ? 'to' : 'from',
  );
  const today = istToday();
  const [viewMonth, setViewMonth] = useState(
    () =>
      parseYearMonth(value.from || value.to || today) ?? {
        year: new Date().getUTCFullYear(),
        month: new Date().getUTCMonth(),
      },
  );

  // The list RPCs reject a range that ends before it starts, which would turn
  // the whole table into an error state; refuse it here instead.
  const inverted = Boolean(draftFrom && draftTo && draftFrom > draftTo);
  const unchanged = draftFrom === value.from && draftTo === value.to;
  // A range that cannot be cleared (a report period) also cannot be open-ended.
  const incomplete = !clearable && (!draftFrom || !draftTo);
  const hasApplied = clearable && Boolean(value.from || value.to);
  const quickRanges: DateRangeChoice[] =
    choices ??
    (pastOnly ? pastPresets : presets).map((preset) => ({
      label: preset.label,
      from: shiftDay(today, preset.fromOffset),
      to: shiftDay(today, preset.toOffset),
    }));

  const handleSelectDay = (iso: string) => {
    if (activeTarget === 'from') {
      setDraftFrom(iso);
      if (draftTo && iso > draftTo) setDraftTo('');
      setActiveTarget('to');
      return;
    }
    if (draftFrom && iso < draftFrom) {
      setDraftFrom(iso);
      setDraftTo('');
      return;
    }
    setDraftTo(iso);
    setActiveTarget('from');
  };

  const focusField = (target: 'from' | 'to', currentValue: string) => {
    setActiveTarget(target);
    const parsed = parseYearMonth(currentValue);
    if (parsed) setViewMonth(parsed);
  };

  return (
    <>
      <div className="grid gap-1.5">
        <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
          Quick ranges
        </p>
        {/* A quick range is a complete choice, so it applies on click. */}
        <div
          className={cn(
            'grid gap-1.5',
            choices || pastOnly ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-3 sm:grid-cols-5',
          )}
          role="group"
        >
          {quickRanges.map((preset) => {
            const range = { from: preset.from, to: preset.to };
            const active = value.from === range.from && value.to === range.to;
            return (
              <Button
                key={preset.label}
                type="button"
                size="sm"
                variant={active ? 'default' : 'outline'}
                aria-pressed={active}
                className="h-8 whitespace-nowrap px-1 text-[11px]"
                onClick={() => onApply(range)}
              >
                {preset.label}
              </Button>
            );
          })}
        </div>
      </div>

      <div className="grid gap-2.5">
        <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
          Custom range
        </p>
        <div className="grid gap-2 sm:grid-cols-2">
          {(
            [
              { key: 'from', label: 'From', day: draftFrom, clear: () => setDraftFrom('') },
              { key: 'to', label: 'To', day: draftTo, clear: () => setDraftTo('') },
            ] as const
          ).map((field) => {
            const active = activeTarget === field.key;
            return (
              <div
                key={field.key}
                className={cn(
                  'flex items-center gap-2 rounded-lg border bg-white px-3 py-2 transition-colors',
                  active
                    ? 'border-blue-500 ring-2 ring-blue-500/20'
                    : 'border-input hover:border-slate-300',
                )}
              >
                <button
                  type="button"
                  onClick={() => focusField(field.key, field.day)}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left outline-none"
                >
                  <CalendarDays
                    className={cn(
                      'size-4 shrink-0',
                      active ? 'text-blue-500' : 'text-muted-foreground',
                    )}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                      {field.label}
                    </span>
                    <span
                      className={cn(
                        'block truncate text-xs font-semibold tabular-nums',
                        field.day ? 'text-heading' : 'font-normal text-muted-foreground',
                      )}
                    >
                      {field.day ? fullDayFormat.format(asDate(field.day)) : 'Select date'}
                    </span>
                  </span>
                </button>
                {field.day ? (
                  <button
                    type="button"
                    aria-label={`Clear ${field.label} date`}
                    onClick={() => {
                      field.clear();
                      setActiveTarget(field.key);
                    }}
                    className="rounded p-0.5 text-muted-foreground hover:bg-slate-100 hover:text-heading"
                  >
                    <X className="size-3.5" />
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>

        <RangeCalendar
          from={draftFrom}
          to={draftTo}
          activeTarget={activeTarget}
          today={today}
          max={pastOnly ? today : undefined}
          viewMonth={viewMonth}
          onViewMonthChange={setViewMonth}
          onSelectDay={handleSelectDay}
        />

        <p
          className={cn('text-xs', inverted ? 'text-destructive' : 'text-muted-foreground')}
          aria-live="polite"
        >
          {inverted
            ? 'The From date must be on or before the To date.'
            : rangeSummary(draftFrom, draftTo)}
        </p>
      </div>

      <DialogFooter className="sm:justify-between">
        {hasApplied ? (
          <Button
            type="button"
            variant="ghost"
            className="text-destructive hover:text-destructive"
            onClick={() => onApply({ from: '', to: '' })}
          >
            Clear filter
          </Button>
        ) : (
          <span />
        )}
        <div className="flex gap-2">
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button
            type="button"
            disabled={inverted || unchanged || incomplete}
            onClick={() => onApply({ from: draftFrom, to: draftTo })}
          >
            Apply range
          </Button>
        </div>
      </DialogFooter>
    </>
  );
}

/**
 * A `yyyy-mm-dd` range picker: one-click quick ranges, or a custom pair of
 * dates. `onApply` receives the chosen range and the dialog closes itself.
 */
export function DateRangeDialog({
  open,
  onOpenChange,
  title,
  description,
  value,
  pastOnly = false,
  choices,
  clearable = true,
  onApply,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  value: DateRangeValue;
  /** Offer only ranges that end today or earlier, and cap the pickers at today. */
  pastOnly?: boolean;
  /** Replaces the default quick ranges. */
  choices?: DateRangeChoice[];
  /** False for a period that must always have both ends, such as a report range. */
  clearable?: boolean;
  onApply: (range: DateRangeValue) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {/* Mounted with the dialog, so the draft starts from the applied range
            every time it opens. */}
        <DateRangeForm
          value={value}
          pastOnly={pastOnly}
          choices={choices}
          clearable={clearable}
          onCancel={() => onOpenChange(false)}
          onApply={(range) => {
            onApply(range);
            onOpenChange(false);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

function formatDateRangeLabel(value: DateRangeValue, placeholder: string) {
  if (value.from && value.to) {
    if (value.from === value.to) return fullDayFormat.format(asDate(value.from));
    const sameYear = value.from.slice(0, 4) === value.to.slice(0, 4);
    return `${(sameYear ? dayFormat : fullDayFormat).format(asDate(value.from))} – ${fullDayFormat.format(asDate(value.to))}`;
  }
  if (value.from) return `From ${fullDayFormat.format(asDate(value.from))}`;
  if (value.to) return `Until ${fullDayFormat.format(asDate(value.to))}`;
  return placeholder;
}

/**
 * Standard trigger button + `DateRangeDialog` pair for toolbar and report date-range filters.
 */
export function DateRangeField({
  value,
  onApply,
  title = 'Date range',
  description = 'Choose quick ranges or pick custom start and end dates (IST).',
  placeholder = 'All dates',
  pastOnly = false,
  choices,
  clearable = true,
  disabled = false,
  className,
  'aria-label': ariaLabel,
}: {
  value: DateRangeValue;
  onApply: (range: DateRangeValue) => void;
  title?: string;
  description?: string;
  placeholder?: string;
  pastOnly?: boolean;
  choices?: DateRangeChoice[];
  clearable?: boolean;
  disabled?: boolean;
  className?: string;
  'aria-label'?: string;
}) {
  const [open, setOpen] = useState(false);
  const hasValue = Boolean(value.from || value.to);
  return (
    <>
      <Button
        type="button"
        variant="outline"
        disabled={disabled}
        aria-haspopup="dialog"
        aria-label={ariaLabel ?? title}
        className={cn(
          'h-9 w-full justify-between gap-2 bg-white px-3 text-xs font-normal',
          hasValue ? 'font-medium text-heading' : 'text-muted-foreground',
          className,
        )}
        onClick={() => setOpen(true)}
      >
        <span className="flex min-w-0 items-center gap-2">
          <CalendarDays className="size-3.5 shrink-0 text-blue-600" />
          <span className="truncate tabular-nums">{formatDateRangeLabel(value, placeholder)}</span>
        </span>
        <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
      </Button>
      <DateRangeDialog
        open={open}
        onOpenChange={setOpen}
        title={title}
        description={description}
        value={value}
        pastOnly={pastOnly}
        choices={choices}
        clearable={clearable}
        onApply={onApply}
      />
    </>
  );
}
