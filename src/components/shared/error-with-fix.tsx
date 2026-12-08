'use client';

import { CircleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/**
 * A refusal that comes with its way out: the plain reason, then the buttons or list that fix it,
 * inside the same dialog. Never show a raw error code here (docs/ui-standards.md, "Errors").
 */
export function ErrorWithFix({
  title,
  children,
  className,
}: {
  title: string;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div
      role="alert"
      className={cn('rounded-xl border border-amber-200 bg-amber-50/70 p-3.5 text-sm', className)}
    >
      <p className="flex items-start gap-2 font-medium text-amber-900">
        <CircleAlert className="mt-0.5 size-4 shrink-0 text-amber-700" />
        {title}
      </p>
      {children ? <div className="mt-3 space-y-2 pl-6">{children}</div> : null}
    </div>
  );
}
