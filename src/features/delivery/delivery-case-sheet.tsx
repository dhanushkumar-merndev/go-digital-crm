'use client';

import { useQuery } from '@tanstack/react-query';
import {
  AlarmClock,
  ArrowRight,
  CalendarDays,
  CheckCircle2,
  CircleDashed,
  Hand,
  MoreHorizontal,
  RotateCcw,
  ShieldCheck,
  UserRoundPlus,
  XCircle,
} from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useState } from 'react';
import { RecordCustomFields } from '@/features/custom-fields/record-custom-fields';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { ErrorState } from '@/components/shared/page-states';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DatePickerInput } from '@/components/ui/date-picker-input';
import { istToday } from '@/components/ui/day-picker';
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
import { Textarea } from '@/components/ui/textarea';
import { customerDetailHref } from '@/lib/navigation/record-links';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  caseStatusLabels,
  caseStatusVariant,
  closeDeliveryCase,
  fetchDeliveryCase,
  overrideDeliveryPayment,
  rupees,
  setDeliveryReady,
  updateDeliveryCaseWork,
  type DeliveryCaseDetail,
} from './delivery-api';
import { AssignDeliveryCasesDialog } from './delivery-assign-dialog';
import {
  DeliveryHandoverTab,
  DeliveryPdiTab,
  DeliveryPrepTab,
  DeliverySlotTab,
} from './delivery-case-work';
import {
  InfoItem,
  SectionCard,
  dateOnly,
  dateTime,
  deliveryEventLabel,
  formatRegistration,
  slotLabel,
  useDeliveryAction,
} from './delivery-shared';

type SheetTab = 'overview' | 'pdi' | 'prep' | 'slot' | 'handover' | 'timeline';

/** What the person should do next, in one line, from where the delivery is. */
export function deliveryNextStep(detail: DeliveryCaseDetail): { text: string; tab: SheetTab } {
  const lines = detail.readiness.lines;
  const red = (key: string) => lines.find((line) => line.key === key && !line.ok);
  if (detail.status === 'CANCELLED')
    return {
      text: detail.close_reason ? `Closed: ${detail.close_reason}` : 'Delivery cancelled',
      tab: 'timeline',
    };
  if (detail.status === 'DELIVERED')
    return {
      text: `Delivered${detail.handover.gate_pass_number ? ` · ${detail.handover.gate_pass_number}` : ''}`,
      tab: 'handover',
    };
  if (detail.status === 'READY') {
    if (!detail.slot) return { text: 'Book a delivery slot with the customer', tab: 'slot' };
    if (!detail.slot.customer_informed_at)
      return { text: `Tell the customer: ${slotLabel(detail.slot.starts_at)}`, tab: 'slot' };
    return { text: `Hand over on ${slotLabel(detail.slot.starts_at)}`, tab: 'handover' };
  }
  if (detail.status === 'WAITING')
    return { text: 'Waiting for Inventory to allocate a car', tab: 'overview' };
  if (red('PDI')) return { text: 'Do the PDI and fix any defects', tab: 'pdi' };
  if (red('PREPARATION')) return { text: 'Finish preparing the car', tab: 'prep' };
  if (red('DOCUMENTS')) return { text: 'Put the delivery documents together', tab: 'prep' };
  const other = lines.find((line) => !line.ok);
  if (other)
    return {
      text: `Waiting on ${other.label.toLowerCase()}${other.department ? ` (${other.department})` : ''}`,
      tab: 'overview',
    };
  return { text: 'Everything is in place: mark the car ready', tab: 'overview' };
}

export function DeliveryCaseSheet({
  caseId,
  onClose,
}: {
  caseId: string | null;
  onClose: () => void;
}) {
  const detail = useQuery({
    queryKey: ['delivery-case', caseId],
    queryFn: ({ signal }) => fetchDeliveryCase(caseId!, signal),
    enabled: Boolean(caseId),
    retry: retryRpcRead,
  });
  return (
    <Sheet open={Boolean(caseId)} onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" className="flex w-full flex-col gap-0 p-0 sm:max-w-3xl">
        {detail.data && detail.data.id === caseId ? (
          <CaseBody key={detail.data.id} detail={detail.data} onClose={onClose} />
        ) : detail.isError ? (
          <>
            <SheetHeader className="border-b border-slate-100 px-6 py-4 pr-12">
              <SheetTitle>Delivery</SheetTitle>
              <SheetDescription>Could not be opened</SheetDescription>
            </SheetHeader>
            <div className="px-6 py-5">
              <ErrorState
                title="This delivery could not be opened"
                description="It may be in a branch you no longer cover, or it was removed. Refresh the list."
                reference="GDM-DELIVERY-CASE"
                onRetry={() => void detail.refetch()}
                retrying={detail.isFetching}
              />
            </div>
          </>
        ) : (
          <>
            <SheetHeader className="border-b border-slate-100 px-6 py-4 pr-12">
              <SheetTitle>Delivery</SheetTitle>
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

type Dialog = 'assign' | 'followup' | 'note' | 'close' | 'reopen' | 'promised' | 'override' | null;

function CaseBody({ detail, onClose }: { detail: DeliveryCaseDetail; onClose: () => void }) {
  const pathname = usePathname();
  const role = pathname.split('/')[1] ?? 'delivery';
  const next = deliveryNextStep(detail);
  const [tab, setTab] = useState<SheetTab>(() =>
    detail.status === 'CANCELLED' ? 'overview' : next.tab,
  );
  const [dialog, setDialog] = useState<Dialog>(null);
  const { permissions } = detail;
  const open = detail.status !== 'CANCELLED' && detail.status !== 'DELIVERED';
  const editable = permissions.can_work && open;
  const work = useDeliveryAction(
    updateDeliveryCaseWork,
    (input) =>
      ({
        TAKE: 'The delivery is yours',
        RELEASE: 'Back in the queue',
        ASSIGN: 'Assigned',
        NOTE: 'Note added',
        FOLLOWUP: 'Follow-up saved',
        PRIORITY: 'Priority changed',
        PROMISED: 'Promised date changed',
        REOPEN: 'Delivery reopened',
      })[input.action],
    () => setDialog(null),
  );
  const prepOpen = detail.checklist.filter(
    (item) => !item.completed && !item.not_applicable && !item.optional,
  ).length;
  const pdiOpen = detail.pdi
    ? detail.pdi.items.filter((item) => item.status === 'PENDING' || item.status === 'FAILED')
        .length
    : 0;

  return (
    <>
      <SheetHeader className="border-b border-slate-100 px-6 py-4 pr-12">
        <div className="flex flex-wrap items-center gap-2">
          <SheetTitle>{detail.case_number}</SheetTitle>
          <Badge
            variant={caseStatusVariant[detail.status]}
            className="rounded px-2 py-0 text-[11px]"
          >
            {caseStatusLabels[detail.status]}
          </Badge>
          {detail.priority === 'URGENT' || detail.priority === 'HIGH' ? (
            <Badge variant="rose" className="rounded px-2 py-0 text-[11px]">
              {detail.priority === 'URGENT' ? 'Urgent' : 'High priority'}
            </Badge>
          ) : null}
          {detail.payment.overridden && open ? (
            <Badge variant="indigo" className="rounded px-2 py-0 text-[11px]">
              Payment allowed by manager
            </Badge>
          ) : null}
          {detail.readiness.exchange_to_collect ? (
            <Badge variant="violet" className="rounded px-2 py-0 text-[11px]">
              Exchange car to collect
            </Badge>
          ) : null}
        </div>
        <SheetDescription>
          {detail.customer.name} · {detail.booking.vehicle ?? 'Car'} · {detail.branch_name} ·{' '}
          {detail.assigned_user_name ? `with ${detail.assigned_user_name}` : 'not taken yet'}
        </SheetDescription>
        {open ? (
          <button
            type="button"
            onClick={() => setTab(next.tab)}
            className="mt-2 flex w-full items-center gap-2 rounded-lg border border-blue-200 bg-blue-50/70 px-3 py-2 text-left text-xs text-blue-900 hover:bg-blue-50"
          >
            <ArrowRight className="size-3.5 shrink-0" />
            <span className="font-medium">Next:</span> {next.text}
          </button>
        ) : null}
      </SheetHeader>

      <div className="border-b px-6">
        <UnderlineTabs
          ariaLabel="Delivery sections"
          value={tab}
          onValueChange={setTab}
          className="[&_[role=tablist]]:gap-1 [&_button]:px-2.5"
          tabs={[
            { value: 'overview', label: 'Overview' },
            { value: 'pdi', label: 'PDI', count: pdiOpen || undefined },
            { value: 'prep', label: 'Preparation & documents', count: prepOpen || undefined },
            { value: 'slot', label: 'Slot' },
            { value: 'handover', label: 'Handover' },
            { value: 'timeline', label: 'Timeline' },
          ]}
        />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto bg-slate-50/40 px-6 py-5">
        {tab === 'overview' ? (
          <div className="space-y-5">
            <Overview
              detail={detail}
              role={role}
              editable={editable}
              onOverride={() => setDialog('override')}
              onPromised={() => setDialog('promised')}
            />
            <RecordCustomFields type="DELIVERY_CASE" recordId={detail.id} />
          </div>
        ) : null}
        {tab === 'pdi' ? <DeliveryPdiTab detail={detail} editable={editable} /> : null}
        {tab === 'prep' ? <DeliveryPrepTab detail={detail} editable={editable} /> : null}
        {tab === 'slot' ? <DeliverySlotTab detail={detail} editable={editable} /> : null}
        {tab === 'handover' ? <DeliveryHandoverTab detail={detail} editable={editable} /> : null}
        {tab === 'timeline' ? <Timeline detail={detail} /> : null}
      </div>

      <SheetFooter className="flex-row flex-wrap items-center justify-end gap-2 border-t bg-slate-50/60 px-6 py-3.5">
        {!permissions.can_work && !permissions.can_take && open ? (
          <p className="mr-auto text-xs text-muted-foreground">
            {detail.assigned_user_name
              ? `${detail.assigned_user_name} is working this delivery. You can read it.`
              : 'Read only.'}
          </p>
        ) : null}
        {permissions.can_take && open ? (
          <Button
            disabled={work.isPending}
            onClick={() =>
              work.mutate({ caseId: detail.id, version: detail.version, action: 'TAKE' })
            }
          >
            <Hand className="size-4" />
            Take this delivery
          </Button>
        ) : null}
        {permissions.is_lead && open ? (
          <Button variant="outline" onClick={() => setDialog('assign')}>
            <UserRoundPlus className="size-4" />
            {detail.assigned_user_id ? 'Reassign' : 'Assign'}
          </Button>
        ) : null}
        {permissions.can_work && open ? (
          <Button variant="outline" onClick={() => setDialog('followup')}>
            <AlarmClock className="size-4" />
            {detail.next_followup_at
              ? `Follow-up ${dateTime(detail.next_followup_at)}`
              : 'Follow-up'}
          </Button>
        ) : null}
        {permissions.is_lead && detail.status === 'CANCELLED' ? (
          <Button variant="outline" onClick={() => setDialog('reopen')}>
            <RotateCcw className="size-4" />
            Reopen
          </Button>
        ) : null}
        {permissions.can_work ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="icon" aria-label="More delivery actions">
                <MoreHorizontal className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => setDialog('note')}>Add note</DropdownMenuItem>
              {open ? (
                <>
                  <DropdownMenuItem onClick={() => setDialog('promised')}>
                    Change promised date…
                  </DropdownMenuItem>
                  {(['NORMAL', 'HIGH', 'URGENT'] as const)
                    .filter((priority) => priority !== detail.priority)
                    .map((priority) => (
                      <DropdownMenuItem
                        key={priority}
                        onClick={() =>
                          work.mutate({
                            caseId: detail.id,
                            version: detail.version,
                            action: 'PRIORITY',
                            priority,
                          })
                        }
                      >
                        Priority: {priority.toLowerCase()}
                      </DropdownMenuItem>
                    ))}
                  {detail.assigned_user_id ? (
                    <DropdownMenuItem
                      onClick={() =>
                        work.mutate({
                          caseId: detail.id,
                          version: detail.version,
                          action: 'RELEASE',
                        })
                      }
                    >
                      Put back in the queue
                    </DropdownMenuItem>
                  ) : null}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem className="text-destructive" onClick={() => setDialog('close')}>
                    <XCircle className="size-4" />
                    Cancel delivery…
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
        <AssignDeliveryCasesDialog
          cases={[detail]}
          branchId={detail.branch_id}
          onClose={() => setDialog(null)}
          onDone={() => setDialog(null)}
        />
      ) : null}
      {dialog === 'followup' ? (
        <FollowupDialog
          detail={detail}
          pending={work.isPending}
          onClose={() => setDialog(null)}
          onSubmit={(at, note) =>
            work.mutate({
              caseId: detail.id,
              version: detail.version,
              action: 'FOLLOWUP',
              followupAt: at,
              note,
            })
          }
        />
      ) : null}
      {dialog === 'promised' ? (
        <PromisedDialog
          detail={detail}
          pending={work.isPending}
          onClose={() => setDialog(null)}
          onSubmit={(date, note) =>
            work.mutate({
              caseId: detail.id,
              version: detail.version,
              action: 'PROMISED',
              promisedDate: date,
              note,
            })
          }
        />
      ) : null}
      {dialog === 'note' || dialog === 'reopen' ? (
        <TextDialog
          title={dialog === 'note' ? 'Add a note' : 'Reopen this delivery'}
          label={dialog === 'note' ? 'Note' : 'Why it is reopened'}
          submitLabel={dialog === 'note' ? 'Add note' : 'Reopen'}
          minLength={dialog === 'note' ? 2 : 5}
          pending={work.isPending}
          onClose={() => setDialog(null)}
          onSubmit={(text) =>
            work.mutate({
              caseId: detail.id,
              version: detail.version,
              action: dialog === 'note' ? 'NOTE' : 'REOPEN',
              note: text,
            })
          }
        />
      ) : null}
      {dialog === 'close' ? (
        <CloseCaseDialog detail={detail} onClose={() => setDialog(null)} />
      ) : null}
      {dialog === 'override' ? (
        <OverrideDialog detail={detail} onClose={() => setDialog(null)} />
      ) : null}
    </>
  );
}

function Overview({
  detail,
  role,
  editable,
  onOverride,
  onPromised,
}: {
  detail: DeliveryCaseDetail;
  role: string;
  editable: boolean;
  onOverride: () => void;
  onPromised: () => void;
}) {
  const { booking, customer, car, registration, payment, readiness } = detail;
  const ready = useDeliveryAction(setDeliveryReady, (input) =>
    input.ready ? 'Marked ready for delivery' : 'Taken back from ready',
  );
  const [unready, setUnready] = useState(false);
  const clearOverride = useDeliveryAction(overrideDeliveryPayment, 'Payment override removed');
  const open = detail.status !== 'CANCELLED' && detail.status !== 'DELIVERED';
  const readyDone = readiness.lines.filter((line) => line.ok).length;
  const readyTotal = readiness.lines.length;
  const readyPct = readyTotal > 0 ? Math.round((readyDone / readyTotal) * 100) : 0;
  const coveredAmount =
    (payment.paid ?? 0) + (payment.do_pending ?? 0) + (payment.exchange_pending ?? 0);
  const paymentPct =
    payment.payable && payment.payable > 0
      ? Math.min(Math.round((coveredAmount / payment.payable) * 100), 100)
      : 0;

  return (
    <div className="space-y-4">
      {open ? (
        <SectionCard
          title={readiness.ready ? 'Ready to hand over' : 'Before the car can go'}
          action={
            editable && detail.status === 'PREPARING' ? (
              <Button
                size="sm"
                disabled={!readiness.ready || ready.isPending}
                onClick={() =>
                  ready.mutate({ caseId: detail.id, version: detail.version, ready: true })
                }
              >
                <ShieldCheck className="size-3.5" />
                Mark ready
              </Button>
            ) : editable && detail.status === 'READY' ? (
              <Button size="sm" variant="outline" onClick={() => setUnready(true)}>
                Take back from ready
              </Button>
            ) : null
          }
        >
          {readyTotal > 0 ? (
            <div className="mb-3 space-y-1">
              <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                <span>Readiness progress</span>
                <span className="font-medium tabular-nums text-heading">
                  {readyDone} / {readyTotal} ({readyPct}%)
                </span>
              </div>
              <Progress className="h-2 bg-slate-100" value={readyPct} />
            </div>
          ) : null}
          <ul className="divide-y divide-slate-100">
            {readiness.lines.map((line) => (
              <li key={line.key} className="flex items-start gap-3 py-2">
                {line.ok ? (
                  <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-600" />
                ) : (
                  <CircleDashed className="mt-0.5 size-4 shrink-0 text-rose-500" />
                )}
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-heading">{line.label}</p>
                  {line.detail ? (
                    <p
                      className={cn('text-xs', line.ok ? 'text-muted-foreground' : 'text-rose-700')}
                    >
                      {line.detail}
                    </p>
                  ) : null}
                </div>
                {!line.ok && line.department ? (
                  <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-600">
                    {line.department}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
          {detail.status === 'WAITING' ? (
            <p className="mt-2 text-xs text-muted-foreground">
              Once Inventory allocates a car the delivery moves to Preparing: PDI, preparation and
              documents can start then.
            </p>
          ) : null}
        </SectionCard>
      ) : null}

      <SectionCard
        title="Payment"
        action={
          detail.permissions.is_lead && open ? (
            payment.overridden ? (
              <Button
                size="sm"
                variant="outline"
                disabled={clearOverride.isPending}
                onClick={() =>
                  clearOverride.mutate({
                    caseId: detail.id,
                    version: detail.version,
                    reason: 'Override removed',
                    clear: true,
                  })
                }
              >
                Remove override
              </Button>
            ) : !payment.covered ? (
              <Button size="sm" variant="outline" onClick={onOverride}>
                Allow without full payment…
              </Button>
            ) : null
          ) : null
        }
      >
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <InfoItem label="Payable">{rupees(payment.payable)}</InfoItem>
          <InfoItem label="Received">{rupees(payment.paid)}</InfoItem>
          <InfoItem label="Loan DO to come">{rupees(payment.do_pending)}</InfoItem>
          {payment.exchange_pending ? (
            <InfoItem label="Exchange car to come">{rupees(payment.exchange_pending)}</InfoItem>
          ) : null}
          <InfoItem label="Still due">
            <span
              className={cn(
                (payment.due_now ?? 0) > 0 && !payment.overridden
                  ? 'text-rose-700'
                  : 'text-emerald-700',
              )}
            >
              {rupees(payment.due_now)}
            </span>
          </InfoItem>
        </div>
        {payment.payable && payment.payable > 0 ? (
          <div className="mt-3 space-y-1 border-t border-slate-100 pt-2.5">
            <div className="flex items-center justify-between text-[11px] text-muted-foreground">
              <span>
                Covered (received + loan DO{payment.exchange_pending ? ' + exchange car' : ''})
              </span>
              <span className="font-medium tabular-nums text-heading">{paymentPct}%</span>
            </div>
            <Progress className="h-2 bg-slate-100" value={paymentPct} />
          </div>
        ) : null}
        {payment.overridden ? (
          <p className="mt-2 rounded-md bg-indigo-50 px-3 py-2 text-xs text-indigo-900">
            Allowed by the Delivery Manager {dateTime(payment.override_at)}
            {payment.override_reason ? `: ${payment.override_reason}` : ''}
          </p>
        ) : null}
      </SectionCard>

      <SectionCard
        title="Customer"
        action={
          <Link
            href={customerDetailHref(role, customer.id)}
            className="text-xs font-medium text-primary hover:underline"
          >
            Open Customer 360
          </Link>
        }
      >
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <InfoItem label="Name">{customer.name}</InfoItem>
          <InfoItem label="Phone">
            {customer.phone ? (
              <a href={`tel:${customer.phone.replace(/\s/g, '')}`}>{customer.phone}</a>
            ) : (
              '—'
            )}
          </InfoItem>
          <InfoItem label="Email">{customer.email ?? '—'}</InfoItem>
        </div>
      </SectionCard>

      <SectionCard
        title="Booking and car"
        action={
          editable ? (
            <Button size="sm" variant="ghost" onClick={onPromised}>
              <CalendarDays className="size-3.5" />
              Promised date
            </Button>
          ) : null
        }
      >
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <InfoItem label="Booking">{booking.booking_number}</InfoItem>
          <InfoItem label="Car">
            {[booking.vehicle, booking.color].filter(Boolean).join(' · ') || '—'}
          </InfoItem>
          <InfoItem label="Sales Consultant">
            {booking.consultant_name ?? '—'}
            {booking.consultant_phone ? (
              <a
                className="block text-xs text-primary"
                href={`tel:${booking.consultant_phone.replace(/\s/g, '')}`}
              >
                {booking.consultant_phone}
              </a>
            ) : null}
          </InfoItem>
          <InfoItem label="Chassis no.">{car?.chassis_number ?? 'Not allocated'}</InfoItem>
          <InfoItem label="Engine no.">{car?.engine_number ?? '—'}</InfoItem>
          <InfoItem label="Registration">
            {registration?.registration_number
              ? formatRegistration(registration.registration_number)
              : registration?.tr_number
                ? `${registration.tr_number} (temporary till ${dateOnly(registration.tr_valid_until)})`
                : 'Not registered yet'}
          </InfoItem>
          <InfoItem label="Promised delivery">{dateOnly(detail.promised_date)}</InfoItem>
          <InfoItem label="Booked on">{dateOnly(booking.created_at)}</InfoItem>
          <InfoItem label="Loan">{booking.finance_required ? 'Yes' : 'No'}</InfoItem>
        </div>
      </SectionCard>

      {readiness.exchange_to_collect ? (
        <SectionCard title="Exchange car">
          <p className="text-sm text-heading">
            Collect the customer&apos;s old car and its papers at delivery
            {readiness.exchange_value ? ` (agreed value ${rupees(readiness.exchange_value)})` : ''}.
          </p>
        </SectionCard>
      ) : null}
      {detail.next_followup_at || detail.followup_note ? (
        <SectionCard title="Follow-up">
          <p className="text-sm text-heading">
            {dateTime(detail.next_followup_at)}
            {detail.followup_note ? ` — ${detail.followup_note}` : ''}
          </p>
        </SectionCard>
      ) : null}
      {detail.close_reason ? (
        <SectionCard title={caseStatusLabels[detail.status]}>
          <p className="text-sm text-heading">{detail.close_reason}</p>
          <p className="text-xs text-muted-foreground">{dateTime(detail.closed_at)}</p>
        </SectionCard>
      ) : null}
      {unready ? (
        <TextDialog
          title="Take back from ready"
          label="Why it is not ready"
          submitLabel="Take back"
          minLength={5}
          pending={ready.isPending}
          onClose={() => setUnready(false)}
          onSubmit={(text) =>
            ready.mutate(
              { caseId: detail.id, version: detail.version, ready: false, note: text },
              { onSuccess: () => setUnready(false) },
            )
          }
        />
      ) : null}
    </div>
  );
}

function Timeline({ detail }: { detail: DeliveryCaseDetail }) {
  if (detail.events.length === 0)
    return <p className="p-6 text-center text-sm text-muted-foreground">Nothing recorded yet.</p>;
  return (
    <ol className="space-y-3 border-l border-slate-200 pl-4">
      {detail.events.map((event) => (
        <li key={event.id} className="relative">
          <span className="absolute -left-[21px] top-1.5 size-2.5 rounded-full bg-primary" />
          <p className="text-sm font-medium text-heading">{deliveryEventLabel(event.event)}</p>
          <p className="text-xs text-muted-foreground">
            {dateTime(event.created_at)} · {event.actor_name ?? 'System'}
          </p>
          {event.note ? <p className="mt-0.5 text-sm text-heading">{event.note}</p> : null}
        </li>
      ))}
    </ol>
  );
}

function FollowupDialog({
  detail,
  pending,
  onClose,
  onSubmit,
}: {
  detail: DeliveryCaseDetail;
  pending: boolean;
  onClose: () => void;
  onSubmit: (at: string | null, note: string | null) => void;
}) {
  const toLocal = (value: string | null) => {
    const date = value ? new Date(value) : new Date();
    const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString();
    return { date: local.slice(0, 10), time: value ? local.slice(11, 16) : '10:00' };
  };
  const initial = toLocal(detail.next_followup_at);
  const [date, setDate] = useState(initial.date);
  const [time, setTime] = useState(initial.time);
  const [note, setNote] = useState(detail.followup_note ?? '');
  const timestampValid = Boolean(date && !Number.isNaN(Date.parse(`${date}T${time || '10:00'}`)));
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title="Follow-up on this delivery"
      description="You are reminded at this time. Clear it when it is done."
      size="md"
      submitLabel="Save follow-up"
      pending={pending}
      footerExtra={
        detail.next_followup_at ? (
          <Button
            type="button"
            variant="outline"
            disabled={pending}
            onClick={() => onSubmit(null, null)}
          >
            Clear follow-up
          </Button>
        ) : null
      }
      submitDisabled={!timestampValid}
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit(new Date(`${date}T${time || '10:00'}`).toISOString(), note.trim() || null);
      }}
    >
      <FormDialogSection title="When" columns={2}>
        <FormDialogField label="Date" required>
          <DatePickerInput
            value={date}
            min={istToday()}
            clearable={false}
            aria-label="Follow-up date"
            onChange={setDate}
          />
        </FormDialogField>
        <FormDialogField label="Time" required>
          <Input
            type="time"
            value={time}
            aria-label="Follow-up time"
            onChange={(event) => setTime(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="What to check" optional className="sm:col-span-2">
          <Textarea
            value={note}
            maxLength={500}
            placeholder="e.g. Ask Accessories whether the seat covers are fitted"
            onChange={(event) => setNote(event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

function PromisedDialog({
  detail,
  pending,
  onClose,
  onSubmit,
}: {
  detail: DeliveryCaseDetail;
  pending: boolean;
  onClose: () => void;
  onSubmit: (date: string, note: string) => void;
}) {
  const [date, setDate] = useState(detail.promised_date ?? istToday());
  const [note, setNote] = useState('');
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title="Change the promised delivery date"
      description="The booking's expected delivery date changes too, and the Sales Consultant is told."
      size="md"
      submitLabel="Change date"
      pending={pending}
      submitDisabled={!date || note.trim().length < 5}
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit(date, note.trim());
      }}
    >
      <FormDialogSection title="New date" columns={1}>
        <FormDialogField label="Promised date" required>
          <DatePickerInput
            value={date}
            min={istToday()}
            clearable={false}
            aria-label="Promised date"
            onChange={setDate}
          />
        </FormDialogField>
        <FormDialogField label="Why it changed" required>
          <Textarea
            value={note}
            maxLength={500}
            placeholder="e.g. Registration number expected only on Monday"
            onChange={(event) => setNote(event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

function TextDialog({
  title,
  label,
  submitLabel,
  minLength,
  pending,
  onClose,
  onSubmit,
}: {
  title: string;
  label: string;
  submitLabel: string;
  minLength: number;
  pending: boolean;
  onClose: () => void;
  onSubmit: (text: string) => void;
}) {
  const [text, setText] = useState('');
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title={title}
      size="md"
      submitLabel={submitLabel}
      pending={pending}
      submitDisabled={text.trim().length < minLength}
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit(text.trim());
      }}
    >
      <FormDialogSection title={label} columns={1}>
        <FormDialogField label={label} required>
          <Textarea
            value={text}
            maxLength={2000}
            onChange={(event) => setText(event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

function CloseCaseDialog({ detail, onClose }: { detail: DeliveryCaseDetail; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const close = useDeliveryAction(closeDeliveryCase, 'Delivery cancelled', onClose);
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title={`Cancel ${detail.case_number}`}
      description="Any booked slot is freed and the Sales Consultant is told. The Delivery Manager can reopen it later. Cancelling the booking itself is done by Sales."
      size="md"
      destructive
      submitLabel="Cancel delivery"
      pending={close.isPending}
      submitDisabled={reason.trim().length < 5}
      onSubmit={(event) => {
        event.preventDefault();
        close.mutate({ caseId: detail.id, version: detail.version, reason: reason.trim() });
      }}
    >
      <FormDialogSection title="Why" columns={1}>
        <FormDialogField label="Reason" required>
          <Textarea
            value={reason}
            maxLength={500}
            placeholder="e.g. Customer takes delivery at another branch"
            onChange={(event) => setReason(event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

function OverrideDialog({ detail, onClose }: { detail: DeliveryCaseDetail; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const override = useDeliveryAction(
    overrideDeliveryPayment,
    'Delivery allowed before full payment',
    onClose,
  );
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title="Allow delivery without full payment"
      description={`${rupees(detail.payment.due_now)} is still due. Your name, the time and the reason are recorded, shown on this delivery and in the Payment overrides report.`}
      size="md"
      submitLabel="Allow delivery"
      pending={override.isPending}
      submitDisabled={reason.trim().length < 10}
      onSubmit={(event) => {
        event.preventDefault();
        override.mutate({ caseId: detail.id, version: detail.version, reason: reason.trim() });
      }}
    >
      <FormDialogSection title="Why" columns={1}>
        <FormDialogField label="Reason (at least 10 characters)" required>
          <Textarea
            value={reason}
            maxLength={500}
            placeholder="e.g. Corporate order; company pays the balance against invoice within 7 days"
            onChange={(event) => setReason(event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}
