'use client';

import { useQuery } from '@tanstack/react-query';
import {
  ArrowRight,
  Camera,
  CheckCircle2,
  ClipboardCheck,
  Hammer,
  Hand,
  Loader2,
  MoreHorizontal,
  PackageCheck,
  Plus,
  UserRoundPlus,
  XCircle,
} from 'lucide-react';
import { useRef, useState } from 'react';
import { RecordCustomFields } from '@/features/custom-fields/record-custom-fields';
import { useWorkspaceSession } from '@/components/providers/workspace-session-provider';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { ErrorState } from '@/components/shared/page-states';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Progress } from '@/components/ui/progress';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import { useObjectImageUrls } from '@/lib/media-urls';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  addAccessoryJobItem,
  approvalLabels,
  blockerLabels,
  cancelAccessoryJob,
  decideAccessoryItem,
  decideAccessoryReturn,
  fetchAccessoryJob,
  fetchAccessoryPicker,
  itemStatusLabels,
  markAccessoriesFitted,
  recordAccessoryQc,
  removeAccessoryJobItem,
  reserveAccessoryParts,
  rupees,
  startAccessoryFitting,
  updateAccessoryJobWork,
  type JobDetail,
  type JobItem,
} from './accessories-api';
import { AssignAccessoryJobsDialog } from './accessories-assign-dialog';
import {
  accessoryEventLabel,
  dateOnly,
  dateTime,
  discountPercent,
  InfoItem,
  JobStageBadge,
  newRequestId,
  SectionCard,
  TextDialog,
  useAccessoriesAction,
  useJobPhotoUpload,
  type UploadedPhoto,
} from './accessories-shared';

type SheetTab = 'overview' | 'items' | 'photos' | 'timeline';

/** What the person should do next, in one line, from where the job is. */
export function accessoryJobNextStep(detail: JobDetail): { text: string; tab: SheetTab } {
  if (detail.stage === 'CANCELLED')
    return { text: detail.close_reason ?? 'This job was cancelled.', tab: 'timeline' };
  if (detail.stage === 'DONE')
    return {
      text: `Fitted and checked ${dateOnly(detail.completed_at)}. Delivery can hand the car over.`,
      tab: 'overview',
    };
  if (detail.stage === 'QC')
    return { text: 'Check the fitting against the checklist and add after photos.', tab: 'photos' };
  if (detail.stage === 'FITTING')
    return detail.qc_fail_count > 0
      ? {
          text: `Quality check failed: ${detail.qc_note ?? 'fix and mark fitted again'}.`,
          tab: 'items',
        }
      : { text: 'Mark items fitted as they go on the car.', tab: 'items' };
  if (detail.stage === 'READY')
    return {
      text: 'Car and parts are here. Start fitting with the fitter’s name.',
      tab: 'overview',
    };
  if (detail.blockers.includes('APPROVAL'))
    return {
      text: detail.is_lead
        ? 'An item is waiting for your discount approval.'
        : 'An item is waiting for the Accessories Manager’s approval.',
      tab: 'items',
    };
  if (detail.blockers.includes('PARTS'))
    return {
      text:
        detail.counts.ordered > 0
          ? 'Reserve the parts. Anything short goes on a supplier order (Stock & Orders).'
          : 'Parts are on order. The job moves on when they arrive.',
      tab: 'items',
    };
  if (detail.blockers.includes('CAR'))
    return { text: 'Waiting for Inventory to allocate the car.', tab: 'overview' };
  return { text: 'Nothing on this job yet.', tab: 'items' };
}

export function AccessoryJobSheet({
  jobId,
  onClose,
}: {
  jobId: string | null;
  onClose: () => void;
}) {
  const detail = useQuery({
    queryKey: ['accessories', 'job', jobId],
    queryFn: ({ signal }) => fetchAccessoryJob(jobId!, signal),
    enabled: Boolean(jobId),
    retry: retryRpcRead,
  });
  return (
    <Sheet open={Boolean(jobId)} onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" className="flex w-full flex-col gap-0 p-0 sm:max-w-3xl">
        {detail.data && detail.data.id === jobId ? (
          <JobBody key={detail.data.id} detail={detail.data} onClose={onClose} />
        ) : detail.isError ? (
          <>
            <SheetHeader className="border-b border-slate-100 px-6 py-4 pr-12">
              <SheetTitle>Fitting job</SheetTitle>
              <SheetDescription>Could not be opened</SheetDescription>
            </SheetHeader>
            <div className="px-6 py-5">
              <ErrorState
                title="This fitting job could not be opened"
                description="It may be in a branch you no longer cover, or it was removed. Refresh the list."
                reference="GDM-ACCESSORY-JOB"
                onRetry={() => void detail.refetch()}
                retrying={detail.isFetching}
              />
            </div>
          </>
        ) : (
          <>
            <SheetHeader className="border-b border-slate-100 px-6 py-4 pr-12">
              <SheetTitle>Fitting job</SheetTitle>
              <SheetDescription>Loading…</SheetDescription>
            </SheetHeader>
            <div className="space-y-3 px-6 py-5">
              <Skeleton className="h-20 rounded-xl" />
              <Skeleton className="h-64 rounded-xl" />
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

type Dialog = 'assign' | 'note' | 'cancel' | 'start' | 'fitted' | 'qc' | 'add' | null;

function JobBody({ detail, onClose }: { detail: JobDetail; onClose: () => void }) {
  const next = accessoryJobNextStep(detail);
  const [tab, setTab] = useState<SheetTab>(next.tab);
  const [dialog, setDialog] = useState<Dialog>(null);
  const open = detail.stage !== 'DONE' && detail.stage !== 'CANCELLED';
  const mine = detail.assigned_user_id === detail.viewer_id;
  const canTake = open && !detail.assigned_user_id;
  // The work itself is the person on the job's, or the Manager's (the server refuses anyone else).
  const canAct = detail.can_work && (detail.is_lead || mine);
  const hasMenu = canAct || canAddToBooking(detail);
  const work = useAccessoriesAction(
    updateAccessoryJobWork,
    (input) =>
      ({
        TAKE: 'The job is yours',
        RELEASE: 'Back in the queue',
        ASSIGN: 'Assigned',
        NOTE: 'Note added',
      })[input.action],
    () => setDialog(null),
  );
  const reserve = useAccessoriesAction(reserveAccessoryParts, (_input, result) =>
    result.short > 0
      ? `${result.reserved} reserved, ${result.short} short: put them on a supplier order`
      : `${result.reserved} reserved`,
  );
  const cancel = useAccessoriesAction(cancelAccessoryJob, 'Job cancelled', () => setDialog(null));
  const toReserve = detail.items.filter(
    (item) => item.status === 'ORDERED' && item.approval_status !== 'PENDING',
  ).length;
  const reserved = detail.items.filter((item) => item.status === 'ALLOCATED');

  return (
    <>
      <SheetHeader className="border-b border-slate-100 px-6 py-4 pr-12">
        <div className="flex flex-wrap items-center gap-2">
          <SheetTitle>{detail.job_number}</SheetTitle>
          <JobStageBadge stage={detail.stage} />
          {detail.stage === 'WAITING'
            ? detail.blockers.map((blocker) => (
                <Badge key={blocker} variant="warning" className="rounded px-2 py-0 text-[11px]">
                  {blockerLabels[blocker] ?? blocker}
                </Badge>
              ))
            : null}
          {detail.qc_fail_count > 0 && open ? (
            <Badge variant="rose" className="rounded px-2 py-0 text-[11px]">
              QC failed {detail.qc_fail_count}×
            </Badge>
          ) : null}
          {detail.sale ? (
            <Badge variant="sky" className="rounded px-2 py-0 text-[11px]">
              Counter sale
            </Badge>
          ) : null}
        </div>
        <SheetDescription>
          {detail.customer?.name ?? detail.sale?.walk_in_name ?? 'Walk-in'} ·{' '}
          {detail.booking?.vehicle ?? 'Customer’s car'} · {detail.branch_name} ·{' '}
          {detail.assigned_user_name ? `with ${detail.assigned_user_name}` : 'not taken yet'}
        </SheetDescription>
        <button
          type="button"
          onClick={() => setTab(next.tab)}
          className={cn(
            'mt-2 flex w-full items-center gap-2 rounded-lg border px-3 py-2 text-left text-xs',
            open
              ? 'border-blue-200 bg-blue-50/70 text-blue-900 hover:bg-blue-50'
              : 'border-slate-200 bg-slate-50 text-slate-700',
          )}
        >
          <ArrowRight className="size-3.5 shrink-0" />
          <span className="font-medium">{open ? 'Next:' : 'Closed:'}</span> {next.text}
        </button>
      </SheetHeader>

      <div className="border-b px-6">
        <UnderlineTabs
          ariaLabel="Fitting job sections"
          value={tab}
          onValueChange={setTab}
          className="[&_[role=tablist]]:gap-1 [&_button]:px-2.5"
          tabs={[
            { value: 'overview', label: 'Overview' },
            { value: 'items', label: 'Items', count: detail.counts.total },
            {
              value: 'photos',
              label: 'Photos & QC',
              count: detail.before_photos.length + detail.after_photos.length || undefined,
            },
            { value: 'timeline', label: 'Timeline' },
          ]}
        />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto bg-slate-50/40 px-6 py-5">
        {tab === 'overview' ? (
          <div className="space-y-5">
            <Overview detail={detail} onNavigate={setTab} />
            <RecordCustomFields type="ACCESSORY_JOB" recordId={detail.id} />
          </div>
        ) : null}
        {tab === 'items' ? <ItemsTab detail={detail} onAdd={() => setDialog('add')} /> : null}
        {tab === 'photos' ? <PhotosTab detail={detail} /> : null}
        {tab === 'timeline' ? <Timeline detail={detail} /> : null}
      </div>

      <SheetFooter className="flex-row flex-wrap items-center justify-end gap-2 border-t bg-slate-50/60 px-6 py-3.5">
        {!canAct && !canTake && open ? (
          <p className="mr-auto text-xs text-muted-foreground">
            {detail.assigned_user_name
              ? `${detail.assigned_user_name} is working this job. You can read it.`
              : 'Read only.'}
          </p>
        ) : null}
        {canTake ? (
          <Button
            disabled={work.isPending}
            onClick={() =>
              work.mutate({ jobId: detail.id, version: detail.version, action: 'TAKE' })
            }
          >
            <Hand className="size-4" />
            Take this job
          </Button>
        ) : null}
        {detail.is_lead && open ? (
          <Button variant="outline" onClick={() => setDialog('assign')}>
            <UserRoundPlus className="size-4" />
            {detail.assigned_user_id ? 'Reassign' : 'Assign'}
          </Button>
        ) : null}
        {canAct && open && toReserve > 0 ? (
          <Button
            variant="outline"
            disabled={reserve.isPending}
            onClick={() => reserve.mutate({ jobId: detail.id, version: detail.version })}
          >
            {reserve.isPending ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <PackageCheck className="size-4" />
            )}
            Reserve parts ({toReserve})
          </Button>
        ) : null}
        {canAct && detail.stage === 'READY' ? (
          <Button onClick={() => setDialog('start')}>
            <Hammer className="size-4" />
            Start fitting
          </Button>
        ) : null}
        {canAct && detail.stage === 'FITTING' && reserved.length > 0 ? (
          <Button onClick={() => setDialog('fitted')}>
            <CheckCircle2 className="size-4" />
            Mark fitted
          </Button>
        ) : null}
        {canAct && detail.stage === 'FITTING' && reserved.length === 0 ? (
          <Button onClick={() => setDialog('fitted')}>
            <CheckCircle2 className="size-4" />
            Send to quality check
          </Button>
        ) : null}
        {canAct && detail.stage === 'QC' ? (
          <Button onClick={() => setDialog('qc')}>
            <ClipboardCheck className="size-4" />
            Quality check
          </Button>
        ) : null}
        {hasMenu ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="icon" aria-label="More job actions">
                <MoreHorizontal className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {canAct ? (
                <DropdownMenuItem onClick={() => setDialog('note')}>Add note</DropdownMenuItem>
              ) : null}
              {canAddToBooking(detail) ? (
                <DropdownMenuItem onClick={() => setDialog('add')}>Add an item…</DropdownMenuItem>
              ) : null}
              {open && detail.assigned_user_id && (mine || detail.is_lead) ? (
                <DropdownMenuItem
                  onClick={() =>
                    work.mutate({ jobId: detail.id, version: detail.version, action: 'RELEASE' })
                  }
                >
                  Put back in the queue
                </DropdownMenuItem>
              ) : null}
              {open && detail.is_lead ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    className="text-destructive"
                    onClick={() => setDialog('cancel')}
                  >
                    <XCircle className="size-4" />
                    Cancel job…
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
      </SheetFooter>

      {dialog === 'assign' ? (
        <AssignAccessoryJobsDialog
          jobs={[detail]}
          branchId={detail.branch_id}
          onClose={() => setDialog(null)}
          onDone={() => setDialog(null)}
        />
      ) : null}
      {dialog === 'note' ? (
        <TextDialog
          title="Add a note"
          label="Note"
          submitLabel="Add note"
          pending={work.isPending}
          onClose={() => setDialog(null)}
          onSubmit={(note) =>
            work.mutate({ jobId: detail.id, version: detail.version, action: 'NOTE', note })
          }
        />
      ) : null}
      {dialog === 'cancel' ? (
        <TextDialog
          title={`Cancel ${detail.job_number}`}
          description="Reserved parts go back to free stock. Fitted items stay fitted; return them first if they come off."
          label="Why it is cancelled"
          submitLabel="Cancel job"
          destructive
          minLength={5}
          pending={cancel.isPending}
          onClose={() => setDialog(null)}
          onSubmit={(reason) =>
            cancel.mutate({ jobId: detail.id, version: detail.version, reason })
          }
        />
      ) : null}
      {dialog === 'start' ? (
        <StartFittingDialog detail={detail} onClose={() => setDialog(null)} />
      ) : null}
      {dialog === 'fitted' ? (
        <MarkFittedDialog detail={detail} items={reserved} onClose={() => setDialog(null)} />
      ) : null}
      {dialog === 'qc' ? <QcDialog detail={detail} onClose={() => setDialog(null)} /> : null}
      {dialog === 'add' && detail.booking ? (
        <AddItemDialog detail={detail} onClose={() => setDialog(null)} />
      ) : null}
    </>
  );
}

// ------------------------------------------------------------------ overview
function Overview({
  detail,
  onNavigate,
}: {
  detail: JobDetail;
  onNavigate: (tab: SheetTab) => void;
}) {
  const { booking, sale, counts } = detail;
  const steps: {
    label: string;
    done: boolean;
    when: string | null;
    tab: SheetTab;
  }[] = [
    { label: 'Items picked', done: counts.total > 0, when: detail.created_at, tab: 'items' },
    {
      label: 'Parts reserved',
      done: counts.total > 0 && counts.ordered === 0 && counts.pending_approval === 0,
      when: null,
      tab: 'items',
    },
    {
      label: 'Fitting started',
      done: Boolean(detail.started_at),
      when: detail.started_at,
      tab: 'overview',
    },
    { label: 'Fitted', done: Boolean(detail.fitted_at), when: detail.fitted_at, tab: 'items' },
    {
      label: 'Quality checked',
      done: Boolean(detail.qc_passed_at),
      when: detail.qc_passed_at,
      tab: 'photos',
    },
  ];
  const done = steps.filter((step) => step.done).length;
  const percent = Math.round((done / steps.length) * 100);
  return (
    <div className="space-y-4">
      <SectionCard
        title="Progress"
        action={
          <span className="text-[11px] font-medium tabular-nums text-muted-foreground">
            {done}/{steps.length} complete ({percent}%)
          </span>
        }
      >
        <Progress value={percent} className="h-1.5" />
        <ol className="mt-3 grid gap-2 sm:grid-cols-5">
          {steps.map((step, index) => (
            <li key={step.label}>
              <button
                type="button"
                onClick={() => onNavigate(step.tab)}
                className={cn(
                  'w-full rounded-lg border px-2.5 py-2 text-left text-xs transition-colors',
                  step.done
                    ? 'border-emerald-200 bg-emerald-50/70 text-emerald-900 hover:bg-emerald-50'
                    : 'border-slate-200 bg-white text-muted-foreground hover:bg-slate-50',
                )}
              >
                <span className="flex items-center gap-1.5 font-medium">
                  <CheckCircle2
                    className={cn(
                      'size-3.5 shrink-0',
                      step.done ? 'text-emerald-600' : 'opacity-30',
                    )}
                  />
                  <span className="truncate">{step.label}</span>
                </span>
                <span className="mt-0.5 block pl-5 text-[11px] text-muted-foreground">
                  {step.done && step.when
                    ? dateTime(step.when)
                    : step.done
                      ? 'Ready'
                      : `Step ${index + 1}`}
                </span>
              </button>
            </li>
          ))}
        </ol>
      </SectionCard>

      <SectionCard title="Job">
        <div className="grid gap-3 sm:grid-cols-3">
          <InfoItem label="Items">
            {counts.fitted} of {counts.total} fitted · {counts.reserved} reserved
          </InfoItem>
          <InfoItem label="Value">{rupees(counts.value)}</InfoItem>
          <InfoItem label="Fit by">{detail.due_on ? dateOnly(detail.due_on) : 'No date'}</InfoItem>
          <InfoItem label="With">{detail.assigned_user_name ?? 'Not taken yet'}</InfoItem>
          <InfoItem label="Fitter">{detail.fitter_name ?? '—'}</InfoItem>
          <InfoItem label="Checked by">
            {detail.qc_by_name ? `${detail.qc_by_name}, ${dateTime(detail.qc_passed_at)}` : '—'}
          </InfoItem>
        </div>
        {detail.sales_note ? (
          <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900">
            <span className="font-medium">From Sales:</span> {detail.sales_note}
          </p>
        ) : null}
      </SectionCard>

      {booking ? (
        <SectionCard title={`Booking ${booking.booking_number}`}>
          <div className="grid gap-3 sm:grid-cols-3">
            <InfoItem label="Customer">
              {detail.customer?.name ?? '—'}
              {detail.customer?.phone ? (
                <span className="block text-xs text-muted-foreground">{detail.customer.phone}</span>
              ) : null}
            </InfoItem>
            <InfoItem label="Car">{booking.vehicle ?? '—'}</InfoItem>
            <InfoItem label="Sales Consultant">{booking.consultant_name ?? '—'}</InfoItem>
            <InfoItem label="Allocated car">
              {booking.car?.vin ?? booking.car?.chassis_number ?? (
                <span className="text-amber-700">Not allocated yet</span>
              )}
              {booking.car?.color ? (
                <span className="block text-xs text-muted-foreground">{booking.car.color}</span>
              ) : null}
            </InfoItem>
            <InfoItem label="Delivery">
              {booking.expected_delivery_date ? dateOnly(booking.expected_delivery_date) : '—'}
            </InfoItem>
            <InfoItem label="Added after booking">{rupees(booking.addons)}</InfoItem>
            <InfoItem label="Customer pays">{rupees(booking.payment.payable)}</InfoItem>
            <InfoItem label="Paid">{rupees(booking.payment.paid)}</InfoItem>
            <InfoItem label="Balance">
              <span className={booking.payment.balance > 0 ? 'text-amber-700' : 'text-emerald-700'}>
                {rupees(booking.payment.balance)}
              </span>
            </InfoItem>
          </div>
        </SectionCard>
      ) : null}

      {sale ? (
        <SectionCard title={`Counter sale ${sale.sale_number}`}>
          <div className="grid gap-3 sm:grid-cols-3">
            <InfoItem label="Customer">
              {detail.customer?.name ?? sale.walk_in_name ?? 'Walk-in'}
              <span className="block text-xs text-muted-foreground">
                {detail.customer?.phone ?? sale.walk_in_phone ?? ''}
              </span>
            </InfoItem>
            <InfoItem label="Bill">{rupees(sale.total)}</InfoItem>
            <InfoItem label="Fit on">{sale.fitting_on ? dateOnly(sale.fitting_on) : '—'}</InfoItem>
          </div>
        </SectionCard>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------ items
function ItemsTab({ detail, onAdd }: { detail: JobDetail; onAdd: () => void }) {
  const [decide, setDecide] = useState<{
    item: JobItem;
    kind: 'item' | 'return';
    approve: boolean;
  } | null>(null);
  const [remove, setRemove] = useState<JobItem | null>(null);
  const decideItem = useAccessoriesAction(
    decideAccessoryItem,
    (input) => (input.approve ? 'Discount approved' : 'Item declined'),
    () => setDecide(null),
  );
  const decideReturn = useAccessoriesAction(
    decideAccessoryReturn,
    (input) => (input.approve ? 'Returned to stock' : 'Return declined'),
    () => setDecide(null),
  );
  const removeItem = useAccessoriesAction(
    removeAccessoryJobItem,
    (input) =>
      detail.items.find((item) => item.id === input.itemId)?.status === 'FITTED'
        ? 'Return asked; the Manager decides'
        : 'Item removed',
    () => setRemove(null),
  );
  const items = detail.items;
  return (
    <div className="space-y-4">
      <SectionCard
        title="Items on this car"
        action={
          canAddToBooking(detail) ? (
            <Button size="sm" variant="outline" onClick={onAdd}>
              <Plus className="size-3.5" />
              Add item
            </Button>
          ) : null
        }
      >
        {items.length === 0 ? (
          <p className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">
            Nothing picked yet. Sales picks items on the quotation; the desk can add more.
          </p>
        ) : (
          <div className="-mx-4 overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4">Item</TableHead>
                  <TableHead className="text-right">Qty</TableHead>
                  <TableHead className="text-right">Price</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="w-10 pr-4" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {items.map((item) => {
                  const off = discountPercent(item.mrp, item.unit_price);
                  const returnAsked = Boolean(item.return_requested_at && !item.returned_at);
                  const actions: Array<{ label: string; run: () => void; danger?: boolean }> = [];
                  if (
                    detail.is_lead &&
                    item.approval_status === 'PENDING' &&
                    item.status === 'ORDERED'
                  ) {
                    actions.push({
                      label: 'Approve discount',
                      run: () => setDecide({ item, kind: 'item', approve: true }),
                    });
                    actions.push({
                      label: 'Decline item…',
                      run: () => setDecide({ item, kind: 'item', approve: false }),
                      danger: true,
                    });
                  }
                  if (detail.is_lead && returnAsked) {
                    actions.push({
                      label: 'Approve return',
                      run: () => setDecide({ item, kind: 'return', approve: true }),
                    });
                    actions.push({
                      label: 'Decline return…',
                      run: () => setDecide({ item, kind: 'return', approve: false }),
                      danger: true,
                    });
                  }
                  if (
                    detail.can_work &&
                    (detail.is_lead || detail.assigned_user_id === detail.viewer_id) &&
                    item.status !== 'CANCELLED' &&
                    !returnAsked &&
                    !item.returned_at &&
                    (item.status === 'FITTED' || item.source === 'DESK' || detail.is_lead)
                  )
                    actions.push({
                      label: item.status === 'FITTED' ? 'Ask to return…' : 'Remove…',
                      run: () => setRemove(item),
                      danger: true,
                    });
                  return (
                    <TableRow
                      key={item.id}
                      className={cn(item.status === 'CANCELLED' && 'opacity-55')}
                    >
                      <TableCell className="max-w-64 pl-4">
                        <span className="block truncate font-medium text-heading" title={item.name}>
                          {item.name}
                        </span>
                        <span className="block text-[11px] text-muted-foreground">
                          {item.part_number}
                          {item.pack_name ? ` · ${item.pack_name}` : ''}
                          {item.source === 'DESK'
                            ? ` · added by ${item.added_by_name ?? 'the desk'}`
                            : ' · from the quotation'}
                        </span>
                        {item.note ? (
                          <span className="block text-[11px] text-slate-600">{item.note}</span>
                        ) : null}
                      </TableCell>
                      <TableCell className="text-right text-xs tabular-nums">
                        {item.quantity}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-right text-xs tabular-nums">
                        {item.free_offer ? (
                          <>
                            <Badge variant="success" className="rounded px-2 py-0 text-[11px]">
                              Free
                            </Badge>
                            <span className="block text-[11px] text-muted-foreground">
                              MRP {rupees(item.mrp)} · showroom offer
                            </span>
                          </>
                        ) : (
                          <>
                            {rupees(item.unit_price)}
                            {off ? (
                              <span className="block text-[11px] text-muted-foreground">
                                MRP {rupees(item.mrp)} · {off}% off
                              </span>
                            ) : null}
                          </>
                        )}
                      </TableCell>
                      <TableCell className="text-xs">
                        <span
                          className={cn(
                            'font-medium',
                            item.status === 'FITTED' && 'text-emerald-700',
                            item.status === 'ALLOCATED' && 'text-teal-700',
                            item.status === 'ORDERED' && 'text-amber-700',
                          )}
                        >
                          {item.returned_at ? 'Returned' : itemStatusLabels[item.status]}
                        </span>
                        {item.status === 'ORDERED' && item.approval_status !== 'PENDING' ? (
                          <span className="block text-[11px] text-muted-foreground">
                            {item.available >= item.quantity
                              ? `${item.available} free in stock`
                              : `Short: ${Math.max(item.available, 0)} free`}
                          </span>
                        ) : null}
                        {item.approval_status !== 'NOT_NEEDED' ? (
                          <span
                            className={cn(
                              'block text-[11px]',
                              item.approval_status === 'PENDING'
                                ? 'text-amber-700'
                                : 'text-muted-foreground',
                            )}
                          >
                            {approvalLabels[item.approval_status]}
                            {item.approved_by_name ? ` · ${item.approved_by_name}` : ''}
                          </span>
                        ) : null}
                        {returnAsked ? (
                          <span className="block text-[11px] text-rose-700">
                            Return asked: {item.return_reason}
                          </span>
                        ) : null}
                      </TableCell>
                      <TableCell className="pr-4">
                        {actions.length > 0 ? (
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button
                                variant="ghost"
                                size="icon"
                                className="size-7"
                                aria-label={`Actions for ${item.name}`}
                              >
                                <MoreHorizontal className="size-4" />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              {actions.map((action) => (
                                <DropdownMenuItem
                                  key={action.label}
                                  className={action.danger ? 'text-destructive' : undefined}
                                  onClick={action.run}
                                >
                                  {action.label}
                                </DropdownMenuItem>
                              ))}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
        <p className="mt-3 text-[11px] text-muted-foreground">
          Items added after booking raise what the customer pays. Above {detail.discount_limit_pct}%
          off MRP, an Executive’s price waits for the Accessories Manager.
        </p>
      </SectionCard>

      {decide && decide.approve ? (
        <FormDialog
          open
          onOpenChange={(value) => !value && setDecide(null)}
          title={decide.kind === 'item' ? 'Approve this discount' : 'Approve this return'}
          description={
            decide.kind === 'item'
              ? `${decide.item.name} at ${rupees(decide.item.unit_price)} (MRP ${rupees(decide.item.mrp)}). The customer pays this price.`
              : `${decide.item.name} comes off the car and goes back to stock. The customer no longer pays for it.`
          }
          size="md"
          submitLabel="Approve"
          pending={decideItem.isPending || decideReturn.isPending}
          onSubmit={(event) => {
            event.preventDefault();
            const input = {
              itemId: decide.item.id,
              version: decide.item.version,
              approve: true,
              note: null,
            };
            if (decide.kind === 'item') decideItem.mutate(input);
            else decideReturn.mutate(input);
          }}
        >
          <p className="text-sm text-muted-foreground">This is written to the job’s timeline.</p>
        </FormDialog>
      ) : null}
      {decide && !decide.approve ? (
        <TextDialog
          title={decide.kind === 'item' ? 'Decline this item' : 'Decline this return'}
          description={
            decide.kind === 'item'
              ? 'The item comes off the job. The person who added it is told why.'
              : 'The item stays on the car and stays billed.'
          }
          label="Reason"
          submitLabel="Decline"
          destructive
          minLength={3}
          pending={decideItem.isPending || decideReturn.isPending}
          onClose={() => setDecide(null)}
          onSubmit={(note) => {
            const input = {
              itemId: decide.item.id,
              version: decide.item.version,
              approve: false,
              note,
            };
            if (decide.kind === 'item') decideItem.mutate(input);
            else decideReturn.mutate(input);
          }}
        />
      ) : null}
      {remove ? (
        <TextDialog
          title={remove.status === 'FITTED' ? `Return ${remove.name}` : `Remove ${remove.name}`}
          description={
            remove.status === 'FITTED'
              ? 'A fitted item comes off only with the Accessories Manager’s approval. Stock goes back when approved.'
              : 'Any reserved stock is released. The customer no longer pays for it.'
          }
          label="Reason"
          submitLabel={remove.status === 'FITTED' ? 'Ask to return' : 'Remove'}
          destructive
          minLength={3}
          pending={removeItem.isPending}
          onClose={() => setRemove(null)}
          onSubmit={(reason) =>
            removeItem.mutate({ itemId: remove.id, version: remove.version, reason })
          }
        />
      ) : null}
    </div>
  );
}

function AddItemDialog({ detail, onClose }: { detail: JobDetail; onClose: () => void }) {
  const [searchText, setSearchText] = useState('');
  const search = useDebouncedValue(searchText, 300);
  const [picked, setPicked] = useState<{
    id: string;
    name: string;
    price: number;
    free: boolean;
  } | null>(null);
  const [quantity, setQuantity] = useState('1');
  const [price, setPrice] = useState('');
  const [note, setNote] = useState('');
  const [requestId] = useState(newRequestId);
  const picker = useQuery({
    queryKey: ['accessories', 'picker', detail.booking?.model_id, detail.branch_id, search],
    queryFn: ({ signal }) =>
      fetchAccessoryPicker(
        {
          model: null,
          modelId: detail.booking?.model_id ?? null,
          branchId: detail.branch_id,
          search,
        },
        signal,
      ),
  });
  const add = useAccessoriesAction(
    addAccessoryJobItem,
    (_input, result) =>
      result.approval === 'PENDING'
        ? 'Added; the discount waits for the Accessories Manager'
        : 'Item added',
    onClose,
  );
  const unitPrice = Number(price);
  const qty = Number(quantity);
  const off = picked ? discountPercent(picked.price, unitPrice) : null;
  // Free at this showroom: the server adds it at nothing and nobody approves a discount.
  const needsApproval =
    !picked?.free && !detail.is_lead && off !== null && off > detail.discount_limit_pct;
  const valid =
    picked &&
    Number.isInteger(qty) &&
    qty >= 1 &&
    qty <= 20 &&
    unitPrice > 0 &&
    unitPrice <= picked.price;
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title={`Add to ${detail.job_number}`}
      description="The customer asked for more. It is added to the booking and raises what they pay."
      size="lg"
      submitLabel={
        picked?.free ? 'Add free item' : needsApproval ? 'Add and ask the Manager' : 'Add item'
      }
      pending={add.isPending}
      submitDisabled={!valid}
      onSubmit={(event) => {
        event.preventDefault();
        if (!picked || !detail.booking) return;
        add.mutate({
          bookingId: detail.booking.id,
          accessoryId: picked.id,
          quantity: qty,
          unitPrice,
          note: note.trim() || null,
          requestId,
        });
      }}
    >
      <FormDialogSection title="Item" columns={1}>
        <FormDialogField label="Search the catalogue">
          <Input
            value={searchText}
            onChange={(event) => setSearchText(event.target.value)}
            placeholder="Name or part number"
          />
        </FormDialogField>
        <div className="max-h-56 overflow-y-auto rounded-lg border">
          {picker.isPending ? (
            <div className="space-y-2 p-3">
              <Skeleton className="h-8" />
              <Skeleton className="h-8" />
            </div>
          ) : (picker.data?.items ?? []).length === 0 ? (
            <p className="p-4 text-center text-xs text-muted-foreground">
              No item fits this model by that name.
            </p>
          ) : (
            (picker.data?.items ?? []).map((item) => (
              <button
                type="button"
                key={item.id}
                onClick={() => {
                  setPicked({
                    id: item.id,
                    name: item.name,
                    price: item.price,
                    free: item.free?.free ?? false,
                  });
                  setPrice(String(item.price));
                }}
                className={cn(
                  'flex w-full items-center justify-between gap-3 border-b px-3 py-2 text-left text-xs last:border-b-0 hover:bg-slate-50',
                  picked?.id === item.id && 'bg-blue-50/70',
                )}
              >
                <span className="min-w-0">
                  <span className="block truncate font-medium text-heading">{item.name}</span>
                  <span className="block text-[11px] text-muted-foreground">
                    {item.part_number} · {item.available} free here
                  </span>
                </span>
                <span className="shrink-0 tabular-nums">
                  {item.free?.free ? (
                    <Badge variant="success" className="rounded px-2 py-0 text-[11px]">
                      Free here
                    </Badge>
                  ) : (
                    rupees(item.price)
                  )}
                </span>
              </button>
            ))
          )}
        </div>
      </FormDialogSection>
      {picked ? (
        <FormDialogSection title={picked.name} columns={2}>
          <FormDialogField label="Quantity" required>
            <Input
              type="number"
              min={1}
              max={20}
              value={quantity}
              onChange={(event) => setQuantity(event.target.value)}
            />
          </FormDialogField>
          <FormDialogField
            label="Price each (₹)"
            required
            hint={
              picked.free
                ? `Free at this showroom: the customer pays nothing (MRP ${rupees(picked.price)})`
                : off
                  ? `${off}% off MRP ${rupees(picked.price)}${needsApproval ? ' · above your limit, the Manager approves' : ''}`
                  : `MRP ${rupees(picked.price)}`
            }
          >
            <Input
              type="number"
              min={1}
              max={picked.price}
              disabled={picked.free}
              value={picked.free ? '0' : price}
              onChange={(event) => setPrice(event.target.value)}
            />
          </FormDialogField>
          <FormDialogField label="Note" optional className="sm:col-span-2">
            <Textarea
              value={note}
              maxLength={500}
              onChange={(event) => setNote(event.target.value)}
              placeholder="e.g. Customer asked at the PDI walk-around"
            />
          </FormDialogField>
        </FormDialogSection>
      ) : null}
    </FormDialog>
  );
}

// ------------------------------------------------------------------ fitting
function PhotoPicker({
  detail,
  photos,
  onChange,
  label,
}: {
  detail: JobDetail;
  photos: UploadedPhoto[];
  onChange: (photos: UploadedPhoto[]) => void;
  label: string;
}) {
  const session = useWorkspaceSession();
  const upload = useJobPhotoUpload(detail, session?.organizationId ?? '');
  const input = useRef<HTMLInputElement | null>(null);
  return (
    <FormDialogField label={label} optional hint="Up to 12 photos, 15 MB each.">
      <div className="flex flex-wrap items-center gap-2">
        <input
          ref={input}
          type="file"
          accept="image/*"
          multiple
          className="hidden"
          onChange={async (event) => {
            const files = Array.from(event.target.files ?? []);
            event.target.value = '';
            let current = photos;
            for (const file of files) {
              if (current.length >= 12) break;
              const uploaded = await upload.mutateAsync(file).catch(() => null);
              if (uploaded) {
                current = [...current, uploaded];
                onChange(current);
              }
            }
          }}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={upload.isPending || photos.length >= 12 || !session?.organizationId}
          onClick={() => input.current?.click()}
        >
          {upload.isPending ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <Camera className="size-3.5" />
          )}
          Add photos
        </Button>
        {photos.map((photo) => (
          <Badge key={photo.id} variant="secondary" className="gap-1 rounded px-2 py-0 text-[11px]">
            {photo.name}
            <button
              type="button"
              aria-label={`Remove ${photo.name}`}
              onClick={() => onChange(photos.filter((item) => item.id !== photo.id))}
            >
              <XCircle className="size-3" />
            </button>
          </Badge>
        ))}
      </div>
    </FormDialogField>
  );
}

/** The desk can add to a booked car until it is delivered; adding to a Done job reopens it. */
function canAddToBooking(detail: JobDetail) {
  return (
    detail.can_work &&
    detail.stage !== 'CANCELLED' &&
    detail.booking !== null &&
    !['DELIVERED', 'CANCELLED'].includes(detail.booking.status)
  );
}

function StartFittingDialog({ detail, onClose }: { detail: JobDetail; onClose: () => void }) {
  const [fitter, setFitter] = useState(detail.fitter_name ?? '');
  const [photos, setPhotos] = useState<UploadedPhoto[]>([]);
  const start = useAccessoriesAction(startAccessoryFitting, 'Fitting started', onClose);
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title={`Start fitting ${detail.job_number}`}
      description="Take before photos of the areas you will work on, so any later complaint can be checked."
      size="md"
      submitLabel="Start fitting"
      pending={start.isPending}
      submitDisabled={fitter.trim().length < 2}
      onSubmit={(event) => {
        event.preventDefault();
        start.mutate({
          jobId: detail.id,
          version: detail.version,
          fitter: fitter.trim(),
          photoIds: photos.map((photo) => photo.id),
        });
      }}
    >
      <FormDialogSection title="Fitting" columns={1}>
        <FormDialogField label="Fitter" required hint="The technician doing the work">
          <Input
            value={fitter}
            maxLength={120}
            onChange={(event) => setFitter(event.target.value)}
          />
        </FormDialogField>
        <PhotoPicker detail={detail} photos={photos} onChange={setPhotos} label="Before photos" />
      </FormDialogSection>
    </FormDialog>
  );
}

function MarkFittedDialog({
  detail,
  items,
  onClose,
}: {
  detail: JobDetail;
  items: JobItem[];
  onClose: () => void;
}) {
  const [chosen, setChosen] = useState<string[]>(items.map((item) => item.id));
  const fitted = useAccessoriesAction(
    markAccessoriesFitted,
    (_input, result) =>
      result.remaining > 0
        ? `${result.fitted} fitted, ${result.remaining} still to fit`
        : 'All fitted; sent to quality check',
    onClose,
  );
  const all = chosen.length === items.length;
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title={items.length === 0 ? 'Send to quality check' : 'Mark items fitted'}
      description={
        items.length === 0
          ? 'The rework after the failed check is done. The job goes back to quality check.'
          : 'Fitted items leave stock. When nothing reserved is left, the job goes to quality check.'
      }
      size="md"
      submitLabel={items.length === 0 ? 'Send to quality check' : `Mark ${chosen.length} fitted`}
      pending={fitted.isPending}
      submitDisabled={items.length > 0 && chosen.length === 0}
      onSubmit={(event) => {
        event.preventDefault();
        fitted.mutate({
          jobId: detail.id,
          version: detail.version,
          itemIds: all ? null : chosen,
        });
      }}
    >
      {items.length > 0 ? (
        <FormDialogSection title="Fitted on the car" columns={1}>
          {items.map((item) => (
            <label key={item.id} className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={chosen.includes(item.id)}
                onCheckedChange={(checked) =>
                  setChosen((current) =>
                    checked ? [...current, item.id] : current.filter((id) => id !== item.id),
                  )
                }
              />
              {item.name}
              <span className="text-xs text-muted-foreground">× {item.quantity}</span>
            </label>
          ))}
        </FormDialogSection>
      ) : null}
    </FormDialog>
  );
}

function QcDialog({ detail, onClose }: { detail: JobDetail; onClose: () => void }) {
  const [results, setResults] = useState<Record<string, boolean | undefined>>({});
  const [note, setNote] = useState('');
  const [photos, setPhotos] = useState<UploadedPhoto[]>([]);
  const qc = useAccessoriesAction(
    recordAccessoryQc,
    (_input, result) =>
      result.passed ? 'Passed; Sales and Delivery are told' : 'Failed; back to fitting',
    onClose,
  );
  const answered = detail.qc_items.every((item) => results[item] !== undefined);
  const failed = detail.qc_items.some((item) => results[item] === false);
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title={`Quality check ${detail.job_number}`}
      description="Check every point on the car. A fail sends the job back to the fitter with your note."
      size="lg"
      submitLabel={failed ? 'Fail and send back' : 'Pass'}
      destructive={failed}
      pending={qc.isPending}
      submitDisabled={!answered || (failed && note.trim().length < 3)}
      onSubmit={(event) => {
        event.preventDefault();
        qc.mutate({
          jobId: detail.id,
          version: detail.version,
          results: Object.fromEntries(
            detail.qc_items.map((item) => [item, results[item] === true]),
          ),
          note: note.trim() || null,
          photoIds: photos.map((photo) => photo.id),
        });
      }}
    >
      <FormDialogSection title="Checklist" columns={1}>
        {detail.qc_items.map((item) => (
          <div
            key={item}
            className="flex items-center justify-between gap-3 border-b pb-2 text-sm last:border-b-0"
          >
            <span>{item}</span>
            <span className="flex shrink-0 gap-1">
              <Button
                type="button"
                size="sm"
                variant={results[item] === true ? 'default' : 'outline'}
                aria-label={`${item}: OK`}
                onClick={() => setResults((current) => ({ ...current, [item]: true }))}
              >
                OK
              </Button>
              <Button
                type="button"
                size="sm"
                variant={results[item] === false ? 'destructive' : 'outline'}
                aria-label={`${item}: Not OK`}
                onClick={() => setResults((current) => ({ ...current, [item]: false }))}
              >
                Not OK
              </Button>
            </span>
          </div>
        ))}
      </FormDialogSection>
      <FormDialogSection title="Notes and photos" columns={1}>
        <FormDialogField label="Note" required={failed} optional={!failed}>
          <Textarea
            value={note}
            maxLength={1000}
            onChange={(event) => setNote(event.target.value)}
            placeholder={failed ? 'What to fix, and where' : 'Anything the customer should know'}
          />
        </FormDialogField>
        <PhotoPicker detail={detail} photos={photos} onChange={setPhotos} label="After photos" />
      </FormDialogSection>
    </FormDialog>
  );
}

// ------------------------------------------------------------------ photos and timeline
function PhotosTab({ detail }: { detail: JobDetail }) {
  const results = detail.qc_results ?? {};
  return (
    <div className="space-y-4">
      <SectionCard title="Before fitting">
        <PhotoList photos={detail.before_photos} empty="No before photos." />
      </SectionCard>
      <SectionCard title="After fitting">
        <PhotoList photos={detail.after_photos} empty="No after photos." />
      </SectionCard>
      <SectionCard title="Quality check">
        {Object.keys(results).length === 0 ? (
          <p className="text-sm text-muted-foreground">Not checked yet.</p>
        ) : (
          <ul className="space-y-1.5 text-sm">
            {Object.entries(results).map(([item, ok]) => (
              <li key={item} className="flex items-center gap-2">
                {ok === true ? (
                  <CheckCircle2 className="size-4 text-emerald-600" />
                ) : (
                  <XCircle className="size-4 text-rose-600" />
                )}
                {item}
              </li>
            ))}
          </ul>
        )}
        {detail.qc_note ? (
          <p className="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-700">
            {detail.qc_note}
          </p>
        ) : null}
      </SectionCard>
    </div>
  );
}

function PhotoList({ photos, empty }: { photos: JobDetail['before_photos']; empty: string }) {
  const urls = useObjectImageUrls(photos.map((photo) => photo.id)).data ?? {};
  if (photos.length === 0) return <p className="text-sm text-muted-foreground">{empty}</p>;
  return (
    <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4">
      {photos.map((photo) => (
        <li key={photo.id}>
          {urls[photo.id] ? (
            <a href={urls[photo.id]} target="_blank" rel="noreferrer" title={photo.name ?? 'Photo'}>
              {/* eslint-disable-next-line @next/next/no-img-element -- short-lived private URL */}
              <img
                src={urls[photo.id]}
                alt={photo.name ?? 'Fitting photo'}
                className="aspect-square w-full rounded-lg border object-cover"
              />
            </a>
          ) : (
            <div className="flex aspect-square items-center justify-center rounded-lg border bg-slate-50 text-muted-foreground">
              <Camera className="size-5" />
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

function Timeline({ detail }: { detail: JobDetail }) {
  if (detail.events.length === 0)
    return <p className="text-sm text-muted-foreground">Nothing has happened on this job yet.</p>;
  return (
    <SectionCard title="Timeline">
      <ol className="space-y-3">
        {detail.events.map((event) => (
          <li key={event.id} className="flex gap-3 text-sm">
            <span className="mt-1.5 size-2 shrink-0 rounded-full bg-blue-500" />
            <span className="min-w-0">
              <span className="block font-medium text-heading">
                {accessoryEventLabel(event.event)}
              </span>
              {event.note ? (
                <span className="block whitespace-pre-wrap text-xs text-slate-700">
                  {event.note}
                </span>
              ) : null}
              <span className="block text-[11px] text-muted-foreground">
                {event.actor_name ?? 'System'} · {dateTime(event.created_at)}
              </span>
            </span>
          </li>
        ))}
      </ol>
    </SectionCard>
  );
}
