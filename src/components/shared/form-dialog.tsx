'use client';

import type { FormEvent, ReactNode } from 'react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  type DialogSize,
} from '@/components/ui/dialog';
import { cn } from '@/lib/utils';

/**
 * Standard CRM form modal: fixed header, independently scrollable body with aligned
 * form sections, and a pinned Cancel / Submit footer that never scrolls off screen.
 */
export function FormDialog({
  open,
  onOpenChange,
  title,
  description,
  size = 'lg',
  onSubmit,
  submitLabel = 'Save',
  pendingLabel = 'Saving…',
  cancelLabel = 'Cancel',
  pending = false,
  submitDisabled = false,
  destructive = false,
  errorTitle,
  error,
  footerExtra,
  className,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: ReactNode;
  size?: DialogSize;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  submitLabel?: string;
  pendingLabel?: string;
  cancelLabel?: string;
  pending?: boolean;
  submitDisabled?: boolean;
  destructive?: boolean;
  errorTitle?: string;
  error?: ReactNode;
  footerExtra?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent
        size={size}
        className={cn('flex max-h-[88dvh] flex-col gap-0 overflow-hidden p-0', className)}
      >
        <DialogHeader className="border-b border-slate-100 px-6 py-4">
          <DialogTitle className="text-heading">{title}</DialogTitle>
          {description ? (
            <DialogDescription className="text-xs">{description}</DialogDescription>
          ) : null}
        </DialogHeader>
        <form className="flex min-h-0 flex-1 flex-col" onSubmit={onSubmit}>
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-4">
            {children}
            {error ? (
              <Alert variant="destructive">
                {errorTitle ? <AlertTitle>{errorTitle}</AlertTitle> : null}
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}
          </div>
          <DialogFooter className="items-center border-t border-slate-100 bg-slate-50 px-6 py-3.5 before:hidden sm:justify-between">
            <div className="text-xs text-muted-foreground">{footerExtra}</div>
            <div className="flex w-full flex-col-reverse gap-2 sm:w-auto sm:flex-row sm:items-center">
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={() => onOpenChange(false)}
              >
                {cancelLabel}
              </Button>
              <Button
                type="submit"
                variant={destructive ? 'destructive' : 'default'}
                disabled={pending || submitDisabled}
              >
                {pending ? pendingLabel : submitLabel}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Framed section inside `FormDialog` with crisp white `h-9` inputs and top-aligned rows. */
export function FormDialogSection({
  title,
  description,
  columns = 2,
  className,
  children,
}: {
  title: string;
  description?: string;
  columns?: 1 | 2;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={cn('rounded-xl border border-slate-200/80 bg-slate-50/40 p-4', className)}>
      <div className="mb-3">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-heading-soft">{title}</h3>
        {description ? (
          <p className="mt-0.5 text-[11px] text-muted-foreground">{description}</p>
        ) : null}
      </div>
      <div
        className={cn(
          "grid items-start gap-3 [&_button[role='combobox']]:bg-white [&_input]:h-9 [&_input]:bg-white [&_textarea]:bg-white",
          columns === 2 && 'sm:grid-cols-2',
        )}
      >
        {children}
      </div>
    </section>
  );
}

/** Standard top-aligned field label with required `*` or `(optional)` marker and helper hint. */
export function FormDialogField({
  label,
  required,
  optional,
  hint,
  className,
  children,
}: {
  label: string;
  required?: boolean;
  optional?: boolean;
  hint?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <label className={cn('grid content-start gap-1.5 text-xs font-medium text-heading', className)}>
      <span>
        {label}
        {required ? <span className="ml-0.5 text-rose-500">*</span> : null}
        {optional ? <span className="font-normal text-muted-foreground"> (optional)</span> : null}
      </span>
      {children}
      {hint ? <span className="text-[11px] font-normal text-muted-foreground">{hint}</span> : null}
    </label>
  );
}

/** A full-row checkbox with its label and an explanation underneath, for use inside a section. */
export function FormDialogCheckbox({
  checked,
  onCheckedChange,
  label,
  description,
  disabled,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label: string;
  description?: string;
  disabled?: boolean;
}) {
  return (
    <label className="col-span-full flex cursor-pointer items-start gap-2.5 rounded-lg border border-slate-200/80 bg-white p-3 text-sm has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60">
      <Checkbox
        className="mt-0.5"
        checked={checked}
        disabled={disabled}
        onCheckedChange={(next) => onCheckedChange(next === true)}
      />
      <span className="grid gap-0.5">
        <span className="font-medium text-heading">{label}</span>
        {description ? <span className="text-xs text-muted-foreground">{description}</span> : null}
      </span>
    </label>
  );
}
