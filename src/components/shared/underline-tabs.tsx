'use client';

import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

export type UnderlineTab<Value extends string = string> = {
  value: Value;
  label: string;
  count?: number;
};

/**
 * The Telecaller / Sales Consultant horizontal underline tab bar (`h-10 border-b`
 * with a `2px` `#2563eb` bottom bar and compact count chips).
 */
export function UnderlineTabs<Value extends string>({
  tabs,
  value,
  onValueChange,
  ariaLabel,
  rightSlot,
  className,
}: {
  tabs: ReadonlyArray<UnderlineTab<Value>>;
  value: Value;
  onValueChange: (value: Value) => void;
  ariaLabel?: string;
  rightSlot?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex h-10 min-w-0 items-center gap-3 border-b', className)}>
      <div
        role="tablist"
        aria-label={ariaLabel}
        className="flex h-full min-w-0 flex-1 gap-2 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {tabs.map((tab) => {
          const active = value === tab.value;
          return (
            <button
              key={tab.value}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => onValueChange(tab.value)}
              style={active ? { boxShadow: 'inset 0 -2px 0 #2563eb' } : undefined}
              className={cn(
                'relative flex h-full shrink-0 cursor-pointer items-center gap-1.5 px-3 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-inset',
                active ? 'text-blue-700' : 'text-heading-soft hover:text-blue-700',
              )}
            >
              <span>{tab.label}</span>
              {typeof tab.count === 'number' ? (
                <span
                  className={cn(
                    'grid min-w-5 place-items-center rounded px-1 py-0.5 text-[10px] leading-none tabular-nums',
                    active ? 'bg-blue-50 text-blue-700' : 'bg-slate-100 text-slate-600',
                  )}
                >
                  {tab.count.toLocaleString('en-IN')}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
      {rightSlot ? (
        <div className="flex min-w-0 shrink-0 items-center gap-2 pb-1">{rightSlot}</div>
      ) : null}
    </div>
  );
}
