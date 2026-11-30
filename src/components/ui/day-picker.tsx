'use client';

import * as PopoverPrimitive from '@radix-ui/react-popover';
import { CalendarDays, ChevronLeft, ChevronRight, X } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { parseYearMonth, RangeCalendar } from '@/components/ui/calendar';
import { cn } from '@/lib/utils';

const dayDisplayFormat = new Intl.DateTimeFormat('en-IN', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});

function formatDay(day: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return day;
  return dayDisplayFormat.format(new Date(`${day}T12:00:00Z`));
}

/**
 * A compact "which day am I looking at" control for per-day activity views.
 * Opens a theme-matched calendar popover and adds Prev/Today/Next affordances
 * so stepping through days doesn't require reopening the picker each time.
 */
export function DayPicker({
  value,
  onChange,
  max,
  className,
}: {
  /** yyyy-mm-dd, or '' when no day is selected (falls back to the default view). */
  value: string;
  onChange: (value: string) => void;
  /** yyyy-mm-dd upper bound; defaults to today. */
  max?: string;
  className?: string;
}) {
  const today = max ?? istToday();
  const [open, setOpen] = useState(false);
  const [viewMonth, setViewMonth] = useState(
    () =>
      parseYearMonth(value || today) ?? {
        year: new Date().getUTCFullYear(),
        month: new Date().getUTCMonth(),
      },
  );

  const shift = (days: number) => {
    const base = value || today;
    const next = new Date(`${base}T00:00:00`);
    next.setDate(next.getDate() + days);
    const nextValue = toDateInputValue(next);
    if (nextValue > today) return;
    onChange(nextValue);
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      const target = parseYearMonth(value || today);
      if (target) setViewMonth(target);
    }
    setOpen(nextOpen);
  };

  return (
    <div className={cn('flex items-center gap-1', className)}>
      <Button
        type="button"
        variant="outline"
        size="icon"
        className="size-9 shrink-0 bg-white"
        onClick={() => shift(-1)}
        aria-label="Previous day"
      >
        <ChevronLeft className="size-4" />
      </Button>
      <PopoverPrimitive.Root open={open} onOpenChange={handleOpenChange}>
        <div className="relative flex h-9 min-w-0 flex-1 items-center rounded-lg border border-input bg-white text-xs font-semibold text-heading focus-within:ring-2 focus-within:ring-ring sm:w-44 sm:flex-none">
          <PopoverPrimitive.Trigger asChild>
            <button
              type="button"
              className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 px-2.5 text-left outline-none"
              aria-label={value ? `Selected day ${formatDay(value)}` : 'Filter by day'}
            >
              <CalendarDays className="size-3.5 shrink-0 text-muted-foreground" />
              <span
                className={cn(
                  'truncate tabular-nums',
                  value ? 'text-heading' : 'font-normal text-muted-foreground',
                )}
              >
                {value ? formatDay(value) : 'All days'}
              </span>
            </button>
          </PopoverPrimitive.Trigger>
          {value ? (
            <button
              type="button"
              onClick={() => onChange('')}
              className="mr-1.5 shrink-0 rounded p-0.5 text-muted-foreground hover:bg-slate-100 hover:text-heading"
              aria-label="Clear selected day"
            >
              <X className="size-3.5" />
            </button>
          ) : null}
        </div>
        <PopoverPrimitive.Portal>
          <PopoverPrimitive.Content
            align="start"
            sideOffset={6}
            className="z-50 w-72 rounded-xl border bg-white p-0 shadow-lg outline-none"
          >
            <RangeCalendar
              from={value}
              to={value}
              activeTarget="from"
              today={today}
              max={today}
              viewMonth={viewMonth}
              onViewMonthChange={setViewMonth}
              onSelectDay={(iso) => {
                onChange(iso);
                setOpen(false);
              }}
              className="border-0"
            />
          </PopoverPrimitive.Content>
        </PopoverPrimitive.Portal>
      </PopoverPrimitive.Root>
      <Button
        type="button"
        variant="outline"
        size="icon"
        className="size-9 shrink-0 bg-white"
        onClick={() => shift(1)}
        disabled={value === today || value === ''}
        aria-label="Next day"
      >
        <ChevronRight className="size-4" />
      </Button>
      {value !== today && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-9 shrink-0 bg-white text-xs"
          onClick={() => onChange(today)}
        >
          Today
        </Button>
      )}
    </div>
  );
}

export function toDateInputValue(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** Today's date in the app's operating timezone (Asia/Kolkata), as yyyy-mm-dd. */
export function istToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}
