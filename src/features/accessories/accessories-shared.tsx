'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { Badge } from '@/components/ui/badge';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { uploadOperationalCaseDocument } from '@/features/operations/operational-case-api';
import {
  accessoriesErrorText,
  blockerLabels,
  isAccessoriesConflict,
  jobStageLabels,
  jobStageVariant,
  orderStatusLabels,
  orderStatusVariant,
  saleStatusLabels,
  type JobStage,
  type OrderStatus,
} from './accessories-api';

// Layout helpers, dates and numbers are the same as the other desks'.
export {
  dateOnly,
  dateTime,
  InfoItem,
  SectionCard,
  todayIso,
} from '@/features/finance/finance-case-shared';
export { shortDate, whenLabel } from '@/features/exchange/exchange-shared';

/**
 * Every query family an Accessories change can move: the desk's own lists, the booking card Sales
 * and Customer 360 read, the Delivery gate and what the customer owes.
 */
export const accessoriesQueryFamilies = [
  'accessories',
  'accessory-stock',
  'accessory-movements',
  'accessories-catalog',
  'accessory-categories',
  'customer-operational-cases',
  'delivery-case',
  'delivery-cases',
  'booking-payments',
  'sales-bookings',
  'sales-booking',
] as const;

export function useInvalidateAccessories() {
  const queryClient = useQueryClient();
  return () => {
    for (const key of accessoriesQueryFamilies)
      void queryClient.invalidateQueries({ queryKey: [key] });
  };
}

/** A desk mutation: success toast, refresh of every Accessories view, the reason in words on failure. */
export function useAccessoriesAction<Input, Result>(
  run: (input: Input) => Promise<Result>,
  success: string | ((input: Input, result: Result) => string),
  onSuccess?: (result: Result, input: Input) => void,
) {
  const invalidate = useInvalidateAccessories();
  return useMutation({
    meta: { toast: false },
    mutationFn: run,
    onSuccess: (result, input) => {
      toast.add({
        type: 'success',
        title: typeof success === 'function' ? success(input, result) : success,
      });
      invalidate();
      onSuccess?.(result, input);
    },
    onError: (error) => {
      const detail = (error as { details?: string | null } | null)?.details;
      toast.add({
        type: 'error',
        title: 'Not saved',
        description: detail
          ? `${accessoriesErrorText(error)} ${detail}.`
          : accessoriesErrorText(error),
      });
      if (isAccessoriesConflict(error)) invalidate();
    },
  });
}

export function JobStageBadge({ stage }: { stage: JobStage }) {
  return (
    <Badge variant={jobStageVariant[stage]} className="rounded px-2 py-0 text-[11px]">
      {jobStageLabels[stage]}
    </Badge>
  );
}

export function BlockerText({ blockers }: { blockers: string[] }) {
  if (blockers.length === 0) return null;
  return (
    <span className="block text-[11px] text-amber-700">
      {blockers.map((blocker) => blockerLabels[blocker] ?? blocker).join(' · ')}
    </span>
  );
}

export function OrderStatusBadge({ status }: { status: OrderStatus }) {
  return (
    <Badge variant={orderStatusVariant[status]} className="rounded px-2 py-0 text-[11px]">
      {orderStatusLabels[status]}
    </Badge>
  );
}

export function SaleStatusBadge({ status }: { status: string }) {
  const variant =
    status === 'COMPLETED' ? 'success' : status === 'PENDING_APPROVAL' ? 'warning' : 'secondary';
  return (
    <Badge variant={variant} className="rounded px-2 py-0 text-[11px]">
      {saleStatusLabels[status] ?? status}
    </Badge>
  );
}

const eventLabels: Record<string, string> = {
  job_opened: 'Fitting job opened',
  job_reopened: 'Fitting job reopened',
  job_cancelled: 'Fitting job cancelled',
  taken: 'Taken',
  released: 'Put back in the queue',
  assigned: 'Assigned',
  note: 'Note',
  parts_reserved: 'Parts reserved',
  parts_arrived: 'Parts arrived from the supplier',
  item_added: 'Item added',
  item_approved: 'Discount approved',
  item_declined: 'Discount declined',
  item_removed: 'Item removed',
  return_requested: 'Return asked',
  returned: 'Item returned to stock',
  return_declined: 'Return declined',
  fitting_started: 'Fitting started',
  fitted: 'Items fitted',
  qc_passed: 'Quality check passed',
  qc_failed: 'Quality check failed, back to fitting',
  sales_request: 'Sales asked for a change',
  order_created: 'Supplier order drafted',
  order_edited: 'Supplier order changed',
  order_submitted: 'Sent to the Manager to place',
  order_placed: 'Placed with the supplier',
  order_cancelled: 'Supplier order cancelled',
  order_received: 'Goods received',
  sale_created: 'Counter sale',
  sale_approved: 'Discount approved',
  sale_declined: 'Discount declined',
  sale_cancelled: 'Counter sale cancelled',
  demo_seed: 'Demo data',
};

export function accessoryEventLabel(event: string) {
  return eventLabels[event] ?? event.replaceAll('_', ' ');
}

/** "3 of 5 fitted" or "Nothing ordered". */
export function fittedText(fitted: number, total: number) {
  if (total === 0) return 'No items';
  return `${fitted} of ${total} fitted`;
}

/** Discount against MRP as a whole percent, or null when there is none. */
export function discountPercent(mrp: number, price: number) {
  if (mrp <= 0 || price >= mrp) return null;
  return Math.round(((mrp - price) / mrp) * 100);
}

export function newRequestId() {
  return crypto.randomUUID();
}

export type UploadedPhoto = { id: string; name: string };

/** Before and after photos go to the fitting job's own folder in private storage. */
export function useJobPhotoUpload(job: { id: string; branch_id: string }, organizationId: string) {
  return useMutation({
    meta: { toast: false },
    mutationFn: async (file: File): Promise<UploadedPhoto> => {
      if (!file.type.startsWith('image/')) throw new Error('DOCUMENT_UPLOAD_PRESIGN_FAILED');
      if (file.size > 15 * 1024 * 1024) throw new Error('DOCUMENT_UPLOAD_PRESIGN_FAILED');
      const id = await uploadOperationalCaseDocument({
        organizationId,
        record: { id: job.id, branch_id: job.branch_id, resource_type: 'accessory_job' },
        file,
      });
      return { id, name: file.name };
    },
    onError: (error) =>
      toast.add({
        type: 'error',
        title: 'Upload failed',
        description: accessoriesErrorText(error),
      }),
  });
}

/** A one-field dialog: a note, a reason, a decline. */
export function TextDialog({
  title,
  description,
  label,
  submitLabel,
  minLength = 2,
  optional = false,
  destructive = false,
  pending,
  placeholder,
  onClose,
  onSubmit,
}: {
  title: string;
  description?: string;
  label: string;
  submitLabel: string;
  minLength?: number;
  optional?: boolean;
  destructive?: boolean;
  pending: boolean;
  placeholder?: string;
  onClose: () => void;
  onSubmit: (text: string) => void;
}) {
  const [text, setText] = useState('');
  const ready = optional ? true : text.trim().length >= minLength;
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={title}
      description={description}
      size="md"
      submitLabel={submitLabel}
      pending={pending}
      destructive={destructive}
      submitDisabled={!ready}
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit(text.trim());
      }}
    >
      <FormDialogSection title={label} columns={1}>
        <FormDialogField label={label} required={!optional} optional={optional}>
          <Textarea
            value={text}
            maxLength={1000}
            placeholder={placeholder}
            onChange={(event) => setText(event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}
