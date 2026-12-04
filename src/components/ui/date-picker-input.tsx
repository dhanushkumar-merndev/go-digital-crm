'use client';

import * as PopoverPrimitive from '@radix-ui/react-popover';
import { CalendarDays, X } from 'lucide-react';
import { useState } from 'react';
import { parseYearMonth, RangeCalendar } from '@/components/ui/calendar';
import { istToday } from '@/components/ui/day-picker';
import { cn } from '@/lib/utils';

const dateDisplayFormat = new Intl.DateTimeFormat('en-IN', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});

function formatIsoDate(day: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return day;
  return dateDisplayFormat.format(new Date(`${day}T12:00:00Z`));
}

/**
 * Single `yyyy-mm-dd` date field backed by the theme-matched calendar popover
 * instead of browser-native date inputs. Works cleanly in filter toolbars and dialogs.
 */
export function DatePickerInput({
  id,
  name,
  value,
  defaultValue = '',
  onChange,
  placeholder = 'Select date',
  min,
  max,
  clearable = true,
  disabled = false,
  className,
  'aria-label': ariaLabel,
}: {
  id?: string;
  name?: string;
  value?: string;
  defaultValue?: string;
  onChange?: (value: string) => void;
  placeholder?: string;
  min?: string;
  max?: string;
  clearable?: boolean;
  disabled?: boolean;
  className?: string;
  'aria-label'?: string;
}) {
  const today = istToday();
  const [internalValue, setInternalValue] = useState(defaultValue);
  const currentValue = value ?? internalValue;
  const setValue = (next: string) => {
    if (value === undefined) setInternalValue(next);
    onChange?.(next);
  };
  const [open, setOpen] = useState(false);
  const [viewMonth, setViewMonth] = useState(
    () =>
      parseYearMonth(currentValue || min || today) ?? {
        year: new Date().getUTCFullYear(),
        month: new Date().getUTCMonth(),
      },
  );

  const handleOpenChange = (nextOpen: boolean) => {
    if (disabled) return;
    if (nextOpen) {
      const target = parseYearMonth(currentValue || min || today);
      if (target) setViewMonth(target);
    }
    setOpen(nextOpen);
  };

  const canSelectToday = (!min || today >= min) && (!max || today <= max);

  return (
    <PopoverPrimitive.Root open={open} onOpenChange={handleOpenChange}>
      {name ? <input type="hidden" name={name} value={currentValue} /> : null}
      <div
        className={cn(
          'relative flex h-9 min-w-0 items-center rounded-md border border-input bg-white text-sm transition-colors focus-within:ring-2 focus-within:ring-ring',
          disabled && 'pointer-events-none select-none opacity-50',
          className,
        )}
      >
        <PopoverPrimitive.Trigger asChild>
          <button
            id={id}
            type="button"
            disabled={disabled}
            aria-label={ariaLabel ?? placeholder}
            className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 px-3 text-left outline-none"
          >
            <CalendarDays className="size-3.5 shrink-0 text-muted-foreground" />
            <span
              className={cn(
                'truncate tabular-nums',
                currentValue ? 'font-medium text-heading' : 'text-muted-foreground',
              )}
            >
              {currentValue ? formatIsoDate(currentValue) : placeholder}
            </span>
          </button>
        </PopoverPrimitive.Trigger>
        {clearable && currentValue && !disabled ? (
          <button
            type="button"
            onClick={() => setValue('')}
            className="mr-1.5 shrink-0 rounded p-0.5 text-muted-foreground hover:bg-slate-100 hover:text-heading"
            aria-label={`Clear ${ariaLabel ?? placeholder}`}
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
            from={currentValue}
            to={currentValue}
            activeTarget="from"
            today={today}
            min={min}
            max={max}
            viewMonth={viewMonth}
            onViewMonthChange={setViewMonth}
            onSelectDay={(iso) => {
              setValue(iso);
              setOpen(false);
            }}
            className="border-0"
          />
          {(canSelectToday || (clearable && currentValue)) && (
            <div className="flex items-center justify-between border-t px-3 py-2 text-xs">
              {canSelectToday ? (
                <button
                  type="button"
                  onClick={() => {
                    setValue(today);
                    setOpen(false);
                  }}
                  className="font-semibold text-blue-600 hover:underline"
                >
                  Today
                </button>
              ) : (
                <span />
              )}
              {clearable && currentValue ? (
                <button
                  type="button"
                  onClick={() => {
                    setValue('');
                    setOpen(false);
                  }}
                  className="font-medium text-muted-foreground hover:text-heading"
                >
                  Clear
                </button>
              ) : null}
            </div>
          )}
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
