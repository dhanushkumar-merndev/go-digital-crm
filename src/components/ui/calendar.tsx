'use client';

import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

const WEEKDAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'] as const;
const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

type YearMonth = { year: number; month: number };

function parseYearMonth(day: string): YearMonth | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(5, 7)) - 1;
  if (!Number.isInteger(year) || month < 0 || month > 11) return null;
  return { year, month };
}

function shiftMonth({ year, month }: YearMonth, delta: number): YearMonth {
  const next = new Date(Date.UTC(year, month + delta, 1));
  return { year: next.getUTCFullYear(), month: next.getUTCMonth() };
}

function buildMonthGrid(year: number, month: number) {
  const first = new Date(Date.UTC(year, month, 1));
  const mondayOffset = (first.getUTCDay() + 6) % 7;
  const cells: Array<{ iso: string; day: number; inMonth: boolean }> = [];
  for (let index = 0; index < 42; index += 1) {
    const date = new Date(Date.UTC(year, month, 1 - mondayOffset + index));
    cells.push({
      iso: date.toISOString().slice(0, 10),
      day: date.getUTCDate(),
      inMonth: date.getUTCMonth() === month,
    });
  }
  return cells;
}

export type RangeCalendarProps = {
  from: string;
  to: string;
  activeTarget: 'from' | 'to';
  today: string;
  min?: string;
  max?: string;
  viewMonth?: YearMonth;
  onViewMonthChange?: (next: YearMonth) => void;
  onSelectDay: (iso: string) => void;
  className?: string;
};

/**
 * Theme-matched Monday-first calendar grid for choosing a single or two-ended
 * `yyyy-mm-dd` date range without relying on the browser's native date popup.
 */
export function RangeCalendar({
  from,
  to,
  activeTarget,
  today,
  min,
  max,
  viewMonth: controlledMonth,
  onViewMonthChange,
  onSelectDay,
  className,
}: RangeCalendarProps) {
  const fallbackMonth = parseYearMonth(from || to || today) ?? {
    year: new Date().getUTCFullYear(),
    month: new Date().getUTCMonth(),
  };
  const [internalMonth, setInternalMonth] = useState<YearMonth>(fallbackMonth);
  const [hoveredDay, setHoveredDay] = useState<string>('');
  const viewMonth = controlledMonth ?? internalMonth;
  const setViewMonth = onViewMonthChange ?? setInternalMonth;

  const cells = useMemo(
    () => buildMonthGrid(viewMonth.year, viewMonth.month),
    [viewMonth.month, viewMonth.year],
  );

  const todayYm = parseYearMonth(today) ?? viewMonth;
  const maxYm = max ? parseYearMonth(max) : null;
  const minYm = min ? parseYearMonth(min) : null;

  const minYear = Math.min(minYm?.year ?? todayYm.year - 5, viewMonth.year);
  const maxYear = Math.max(maxYm?.year ?? todayYm.year + 2, viewMonth.year);
  const yearOptions: number[] = [];
  for (let y = minYear; y <= maxYear; y += 1) yearOptions.push(y);

  const prevMonth = shiftMonth(viewMonth, -1);
  const nextMonth = shiftMonth(viewMonth, 1);
  const prevDisabled = Boolean(
    minYm &&
    (prevMonth.year < minYm.year ||
      (prevMonth.year === minYm.year && prevMonth.month < minYm.month)),
  );
  const nextDisabled = Boolean(
    maxYm &&
    (nextMonth.year > maxYm.year ||
      (nextMonth.year === maxYm.year && nextMonth.month > maxYm.month)),
  );

  const previewEnd =
    to || (activeTarget === 'to' && hoveredDay && from && hoveredDay >= from ? hoveredDay : '');
  const rangeStart = from;
  const rangeEnd = previewEnd && (!from || previewEnd >= from) ? previewEnd : '';
  const hasSpan = Boolean(rangeStart && rangeEnd && rangeStart !== rangeEnd);

  return (
    <div className={cn('rounded-xl border bg-white p-3', className)}>
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-8 rounded-lg text-heading-soft hover:bg-slate-100"
          disabled={prevDisabled}
          onClick={() => setViewMonth(prevMonth)}
          aria-label="Previous month"
        >
          <ChevronLeft className="size-4" />
        </Button>

        <div className="flex items-center gap-1.5">
          <select
            aria-label="Select month"
            value={viewMonth.month}
            onChange={(event) =>
              setViewMonth({ year: viewMonth.year, month: Number(event.target.value) })
            }
            className="h-8 cursor-pointer rounded-md border border-transparent bg-transparent px-1.5 text-sm font-semibold text-heading outline-none hover:bg-slate-100 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
          >
            {MONTHS.map((label, index) => {
              const disabled = Boolean(
                (minYm && viewMonth.year === minYm.year && index < minYm.month) ||
                (maxYm && viewMonth.year === maxYm.year && index > maxYm.month),
              );
              return (
                <option key={label} value={index} disabled={disabled}>
                  {label}
                </option>
              );
            })}
          </select>
          <select
            aria-label="Select year"
            value={viewMonth.year}
            onChange={(event) => {
              const nextYear = Number(event.target.value);
              let nextMonthIndex = viewMonth.month;
              if (minYm && nextYear === minYm.year && nextMonthIndex < minYm.month)
                nextMonthIndex = minYm.month;
              if (maxYm && nextYear === maxYm.year && nextMonthIndex > maxYm.month)
                nextMonthIndex = maxYm.month;
              setViewMonth({ year: nextYear, month: nextMonthIndex });
            }}
            className="h-8 cursor-pointer rounded-md border border-transparent bg-transparent px-1.5 text-sm font-semibold tabular-nums text-heading outline-none hover:bg-slate-100 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
          >
            {yearOptions.map((year) => (
              <option key={year} value={year}>
                {year}
              </option>
            ))}
          </select>
        </div>

        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-8 rounded-lg text-heading-soft hover:bg-slate-100"
          disabled={nextDisabled}
          onClick={() => setViewMonth(nextMonth)}
          aria-label="Next month"
        >
          <ChevronRight className="size-4" />
        </Button>
      </div>

      <div className="mb-1 grid grid-cols-7 text-center">
        {WEEKDAYS.map((day) => (
          <span
            key={day}
            className="py-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground"
          >
            {day}
          </span>
        ))}
      </div>

      <div className="grid grid-cols-7 gap-y-1" onMouseLeave={() => setHoveredDay('')}>
        {cells.map((cell) => {
          const disabled = Boolean((min && cell.iso < min) || (max && cell.iso > max));
          const isStart = Boolean(rangeStart && cell.iso === rangeStart);
          const isEnd = Boolean(rangeEnd && cell.iso === rangeEnd);
          const isSelected = isStart || isEnd;
          const isInRange = Boolean(hasSpan && cell.iso > rangeStart && cell.iso < rangeEnd);
          const isToday = cell.iso === today;

          return (
            <div
              key={cell.iso}
              className={cn(
                'flex items-center justify-center',
                isInRange && 'bg-blue-50',
                hasSpan && isStart && 'rounded-l-lg bg-blue-50',
                hasSpan && isEnd && 'rounded-r-lg bg-blue-50',
              )}
            >
              <button
                type="button"
                disabled={disabled}
                onMouseEnter={() => {
                  if (!disabled) setHoveredDay(cell.iso);
                }}
                onClick={() => {
                  if (disabled) return;
                  if (!cell.inMonth) {
                    const targetYm = parseYearMonth(cell.iso);
                    if (targetYm) setViewMonth(targetYm);
                  }
                  onSelectDay(cell.iso);
                }}
                aria-pressed={isSelected}
                aria-label={cell.iso}
                className={cn(
                  'grid h-8 w-full place-items-center rounded-lg text-xs tabular-nums transition-colors outline-none focus-visible:ring-2 focus-visible:ring-blue-500',
                  disabled
                    ? 'cursor-not-allowed text-slate-300 opacity-50'
                    : isSelected
                      ? 'bg-blue-500 font-semibold text-white shadow-xs hover:bg-blue-600'
                      : isInRange
                        ? 'rounded-none font-medium text-blue-700 hover:bg-blue-100/80'
                        : !cell.inMonth
                          ? 'text-slate-400 hover:bg-slate-100 hover:text-heading'
                          : isToday
                            ? 'font-semibold text-blue-600 ring-1 ring-inset ring-blue-300 hover:bg-blue-50'
                            : 'font-medium text-heading-soft hover:bg-slate-100 hover:text-heading',
                )}
              >
                {cell.day}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export { parseYearMonth };
