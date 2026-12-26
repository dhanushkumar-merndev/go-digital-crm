'use client';

import { useQuery } from '@tanstack/react-query';
import {
  AlarmClock,
  ArrowRight,
  CheckCircle2,
  Hand,
  MoreHorizontal,
  RotateCcw,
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
import { customerDetailHref, leadDetailHref } from '@/lib/navigation/record-links';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  closeExchangeCase,
  fetchExchangeCase,
  isOpenStatus,
  offerApprovalLabels,
  rupees,
  updateExchangeCaseWork,
  type ExchangeCaseDetail,
  type ExchangeEvent,
} from './exchange-api';
import { AssignExchangeCasesDialog } from './exchange-assign-dialog';
import {
  ExchangeInspectionTab,
  ExchangePickupTab,
  ExchangePriceTab,
  ExchangeTransferTab,
} from './exchange-case-work';
import {
  ExchangeStatusBadge,
  InfoItem,
  SectionCard,
  dateOnly,
  dateTime,
  exchangeEventLabel,
  formatRegistration,
  gapPercent,
  useExchangeAction,
  whenLabel,
} from './exchange-shared';

type SheetTab = 'overview' | 'inspection' | 'price' | 'pickup' | 'transfer' | 'timeline';

/** What the person should do next, in one line, from where the exchange is. */
export function exchangeNextStep(detail: ExchangeCaseDetail): { text: string; tab: SheetTab } {
  const { price, inspection } = detail;
  switch (detail.status) {
    case 'CANCELLED':
    case 'REJECTED':
      return {
        text: detail.close_reason ?? price.rejection_reason ?? 'Closed',
        tab: 'timeline',
      };
    case 'COMPLETED':
      return {
        text: `RC transferred ${dateOnly(detail.transfer.transferred_on)}; car in the yard`,
        tab: 'transfer',
      };
    case 'DRAFT':
    case 'REQUESTED':
      return { text: 'Call the customer and book the inspection', tab: 'inspection' };
    case 'INSPECTION_SCHEDULED':
      if (!inspection.inspected_at)
        return { text: `Inspect the car: ${whenLabel(inspection.at)}`, tab: 'inspection' };
      return { text: 'Price the car', tab: 'price' };
    case 'EVALUATED':
      if (price.offer_approval === 'PENDING')
        return {
          text: detail.permissions.is_lead
            ? `Approve or send back ${rupees(price.proposed_value)}`
            : 'Waiting for the Exchange Manager to approve the price',
          tab: 'price',
        };
      if (price.offer_approval === 'RETURNED')
        return { text: 'The Manager sent the price back: price it again', tab: 'price' };
      return { text: `Offer ${rupees(price.proposed_value)} to the customer`, tab: 'price' };
    case 'OFFERED':
      if (price.offer_valid_until && price.offer_valid_until < istToday())
        return { text: 'The offer expired: offer again or close', tab: 'price' };
      return {
        text: `Get the customer's answer by ${dateOnly(price.offer_valid_until)}`,
        tab: 'price',
      };
    case 'ACCEPTED':
      if (!detail.booking)
        return { text: 'Accepted; waiting for Sales to book the new car', tab: 'pickup' };
      if (detail.pickup.papers_missing_pickup.length > 0)
        return {
          text: `Collect the papers: ${detail.pickup.papers_missing_pickup.slice(0, 2).join(', ')}${detail.pickup.papers_missing_pickup.length > 2 ? '…' : ''}`,
          tab: 'pickup',
        };
      return { text: 'Take the old car in and post the credit', tab: 'pickup' };
    case 'PICKED_UP':
      if (!detail.transfer.submitted_on)
        return { text: 'File the RC transfer at the RTO', tab: 'transfer' };
      return { text: 'Upload the new RC when the RTO transfers it', tab: 'transfer' };
  }
}

export function ExchangeCaseSheet({
  caseId,
  onClose,
}: {
  caseId: string | null;
  onClose: () => void;
}) {
  const detail = useQuery({
    queryKey: ['exchange-case', caseId],
    queryFn: ({ signal }) => fetchExchangeCase(caseId!, signal),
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
              <SheetTitle>Exchange</SheetTitle>
              <SheetDescription>Could not be opened</SheetDescription>
            </SheetHeader>
            <div className="px-6 py-5">
              <ErrorState
                title="This exchange could not be opened"
                description="It may be in a branch you no longer cover, or it was removed. Refresh the list."
                reference="GDM-EXCHANGE-CASE"
                onRetry={() => void detail.refetch()}
                retrying={detail.isFetching}
              />
            </div>
          </>
        ) : (
          <>
            <SheetHeader className="border-b border-slate-100 px-6 py-4 pr-12">
              <SheetTitle>Exchange</SheetTitle>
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

type Dialog = 'assign' | 'followup' | 'note' | 'close' | 'reopen' | null;

function CaseBody({ detail, onClose }: { detail: ExchangeCaseDetail; onClose: () => void }) {
  const pathname = usePathname();
  const role = pathname.split('/')[1] ?? 'exchange';
  const next = exchangeNextStep(detail);
  const [tab, setTab] = useState<SheetTab>(next.tab);
  const [dialog, setDialog] = useState<Dialog>(null);
  const { permissions } = detail;
  const open = isOpenStatus(detail.status) || detail.status === 'DRAFT';
  const editable = permissions.can_work && open;
  const closed = detail.status === 'CANCELLED' || detail.status === 'REJECTED';
  // After the old car is in, only the Manager cancels (it reverses the credit).
  const canCancel = open && (detail.status !== 'PICKED_UP' || permissions.is_lead);
  const work = useExchangeAction(
    updateExchangeCaseWork,
    (input) =>
      ({
        TAKE: 'The exchange is yours',
        RELEASE: 'Back in the queue',
        ASSIGN: 'Assigned',
        NOTE: 'Note added',
        FOLLOWUP: 'Follow-up saved',
        PRIORITY: 'Priority changed',
        REOPEN: 'Exchange reopened',
      })[input.action],
    () => setDialog(null),
  );
  const papersMissing =
    detail.status === 'PICKED_UP'
      ? detail.pickup.papers_missing_transfer.length
      : detail.pickup.papers_missing_pickup.length;

  return (
    <>
      <SheetHeader className="border-b border-slate-100 px-6 py-4 pr-12">
        <div className="flex flex-wrap items-center gap-2">
          <SheetTitle>{detail.case_number}</SheetTitle>
          <ExchangeStatusBadge status={detail.status} />
          {detail.price.offer_approval === 'PENDING' ? (
            <Badge variant="warning" className="rounded px-2 py-0 text-[11px]">
              Waiting approval
            </Badge>
          ) : null}
          {detail.priority === 'URGENT' || detail.priority === 'HIGH' ? (
            <Badge variant="rose" className="rounded px-2 py-0 text-[11px]">
              {detail.priority === 'URGENT' ? 'Urgent' : 'High priority'}
            </Badge>
          ) : null}
          {detail.checks.hypothecated ? (
            <Badge variant="indigo" className="rounded px-2 py-0 text-[11px]">
              On loan
            </Badge>
          ) : null}
          {!detail.booking && open ? (
            <Badge variant="sky" className="rounded px-2 py-0 text-[11px]">
              Before booking
            </Badge>
          ) : null}
        </div>
        <SheetDescription>
          {detail.customer.name} · {detail.vehicle?.label ?? 'Old car'} · {detail.branch_name} ·{' '}
          {detail.assigned_user_name ? `with ${detail.assigned_user_name}` : 'not taken yet'}
        </SheetDescription>
        {open || closed ? (
          <button
            type="button"
            onClick={() => setTab(next.tab)}
            className={cn(
              'mt-2 flex w-full items-center gap-2 rounded-lg border px-3 py-2 text-left text-xs',
              closed
                ? 'border-slate-200 bg-slate-50 text-slate-700'
                : 'border-blue-200 bg-blue-50/70 text-blue-900 hover:bg-blue-50',
            )}
          >
            <ArrowRight className="size-3.5 shrink-0" />
            <span className="font-medium">{closed ? 'Closed:' : 'Next:'}</span> {next.text}
          </button>
        ) : null}
      </SheetHeader>

      <div className="border-b px-6">
        <UnderlineTabs
          ariaLabel="Exchange sections"
          value={tab}
          onValueChange={setTab}
          className="[&_[role=tablist]]:gap-1 [&_button]:px-2.5"
          tabs={[
            { value: 'overview', label: 'Overview' },
            { value: 'inspection', label: 'Inspection' },
            { value: 'price', label: 'Price & offer' },
            {
              value: 'pickup',
              label: 'Pickup & papers',
              count: papersMissing && detail.status !== 'COMPLETED' ? papersMissing : undefined,
            },
            { value: 'transfer', label: 'RC transfer' },
            { value: 'timeline', label: 'Timeline' },
          ]}
        />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto bg-slate-50/40 px-6 py-5">
        {tab === 'overview' ? (
          <div className="space-y-5">
            <Overview detail={detail} role={role} onNavigate={setTab} />
            <RecordCustomFields type="EXCHANGE_CASE" recordId={detail.id} />
          </div>
        ) : null}
        {tab === 'inspection' ? (
          <ExchangeInspectionTab detail={detail} editable={editable} />
        ) : null}
        {tab === 'price' ? <ExchangePriceTab detail={detail} editable={editable} /> : null}
        {tab === 'pickup' ? <ExchangePickupTab detail={detail} editable={editable} /> : null}
        {tab === 'transfer' ? <ExchangeTransferTab detail={detail} editable={editable} /> : null}
        {tab === 'timeline' ? <Timeline detail={detail} /> : null}
      </div>

      <SheetFooter className="flex-row flex-wrap items-center justify-end gap-2 border-t bg-slate-50/60 px-6 py-3.5">
        {!permissions.can_work && !permissions.can_take && open ? (
          <p className="mr-auto text-xs text-muted-foreground">
            {detail.assigned_user_name
              ? `${detail.assigned_user_name} is working this exchange. You can read it.`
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
            Take this exchange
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
        {permissions.is_lead && closed ? (
          <Button variant="outline" onClick={() => setDialog('reopen')}>
            <RotateCcw className="size-4" />
            Reopen
          </Button>
        ) : null}
        {permissions.can_work || permissions.is_lead ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="icon" aria-label="More exchange actions">
                <MoreHorizontal className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => setDialog('note')}>Add note</DropdownMenuItem>
              {open && permissions.can_work ? (
                <>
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
                </>
              ) : null}
              {canCancel && (permissions.can_work || permissions.is_lead) ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem className="text-destructive" onClick={() => setDialog('close')}>
                    <XCircle className="size-4" />
                    Cancel exchange…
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
        <AssignExchangeCasesDialog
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
      {dialog === 'note' || dialog === 'reopen' ? (
        <TextDialog
          title={dialog === 'note' ? 'Add a note' : 'Reopen this exchange'}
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
    </>
  );
}

function Overview({
  detail,
  role,
  onNavigate,
}: {
  detail: ExchangeCaseDetail;
  role: string;
  onNavigate: (tab: SheetTab) => void;
}) {
  const { customer, vehicle, booking, price, lead } = detail;
  const gap = gapPercent(price.expected_value, price.offered_value ?? price.proposed_value);
  const steps: Array<{ label: string; done: boolean; when: string | null; tab: SheetTab }> = [
    { label: 'Valuation asked', done: true, when: detail.created_at, tab: 'overview' },
    {
      label: 'Inspected',
      done: Boolean(detail.inspection.inspected_at),
      when: detail.inspection.inspected_at,
      tab: 'inspection',
    },
    { label: 'Offered', done: Boolean(price.offered_at), when: price.offered_at, tab: 'price' },
    { label: 'Accepted', done: Boolean(price.agreed_value), when: price.decided_at, tab: 'price' },
    {
      label: 'Taken in',
      done: Boolean(detail.pickup.picked_up_at),
      when: detail.pickup.picked_up_at,
      tab: 'pickup',
    },
    {
      label: 'RC transferred',
      done: Boolean(detail.transfer.transferred_on),
      when: detail.transfer.transferred_on,
      tab: 'transfer',
    },
  ];
  const stepsDone = steps.filter((step) => step.done).length;
  const stepsPct = Math.round((stepsDone / steps.length) * 100);
  return (
    <div className="space-y-4">
      <SectionCard
        title="Progress"
        action={
          <span className="text-[11px] font-medium tabular-nums text-muted-foreground">
            {stepsDone} / {steps.length} steps
          </span>
        }
      >
        <Progress className="mb-3 h-2 bg-slate-100" value={stepsPct} />
        <ol className="grid grid-cols-3 gap-2 sm:grid-cols-6">
          {steps.map((step, index) => (
            <li key={step.label}>
              <button
                type="button"
                onClick={() => onNavigate(step.tab)}
                className={cn(
                  'flex h-full w-full flex-col items-center justify-center rounded-lg border px-2 py-2 text-center transition-colors',
                  step.done
                    ? 'border-emerald-200 bg-emerald-50/70 text-emerald-800 hover:bg-emerald-50'
                    : 'border-slate-200 bg-white text-slate-500 hover:border-slate-300 hover:bg-slate-50/60',
                )}
              >
                <span className="mb-0.5 flex items-center gap-1 text-[11px] font-medium">
                  {step.done ? (
                    <CheckCircle2 className="size-3 shrink-0 text-emerald-600" />
                  ) : (
                    <span className="text-[10px] tabular-nums text-slate-400">{index + 1}.</span>
                  )}
                  <span className="truncate">{step.label}</span>
                </span>
                <span className="text-[10px]">
                  {step.done && step.when ? dateOnly(step.when) : 'Pending'}
                </span>
              </button>
            </li>
          ))}
        </ol>
      </SectionCard>
      <SectionCard
        title="Customer"
        action={
          <Link
            href={customerDetailHref(role, customer.id)}
            className="text-xs font-medium text-primary hover:underline"
          >
            Customer 360
          </Link>
        }
      >
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <InfoItem label="Name">{customer.name}</InfoItem>
          <InfoItem label="Phone">
            {customer.phone ? (
              <a href={`tel:${customer.phone}`} className="text-primary hover:underline">
                {customer.phone}
              </a>
            ) : (
              '—'
            )}
          </InfoItem>
          <InfoItem label="Email">{customer.email ?? '—'}</InfoItem>
          <InfoItem label="Asked by">{detail.requested_by_name ?? '—'}</InfoItem>
          <InfoItem label="Asked on">{dateTime(detail.created_at)}</InfoItem>
          {lead ? (
            <InfoItem label="Enquiry">
              <Link href={leadDetailHref(role, lead.id)} className="text-primary hover:underline">
                {lead.stage ?? 'Open lead'}
              </Link>
              {lead.consultant_name ? ` · ${lead.consultant_name}` : ''}
            </InfoItem>
          ) : null}
        </div>
      </SectionCard>
      <SectionCard title="Old car">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <InfoItem label="Car">{vehicle?.label ?? '—'}</InfoItem>
          <InfoItem label="Registration">
            {vehicle?.registration ? formatRegistration(vehicle.registration) : '—'}
          </InfoItem>
          <InfoItem label="Year">{vehicle?.model_year ?? '—'}</InfoItem>
          <InfoItem label="Kilometres">
            {vehicle?.odometer_km !== null && vehicle?.odometer_km !== undefined
              ? `${vehicle.odometer_km.toLocaleString('en-IN')} km`
              : '—'}
          </InfoItem>
          <InfoItem label="Fuel">{vehicle?.fuel_type ?? '—'}</InfoItem>
          <InfoItem label="Owners">{vehicle?.owners_count ?? vehicle?.ownership ?? '—'}</InfoItem>
          <InfoItem label="Loan">
            {detail.checks.hypothecated
              ? `${detail.checks.loan_bank ?? 'Yes'} · ${rupees(detail.checks.loan_outstanding)}`
              : detail.checks.hypothecated === false
                ? 'No loan'
                : 'Not checked'}
          </InfoItem>
        </div>
      </SectionCard>
      <SectionCard title="Money">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <InfoItem label="Customer expects">{rupees(price.expected_value)}</InfoItem>
          <InfoItem label="Our price">
            {rupees(price.agreed_value ?? price.offered_value ?? price.proposed_value)}
            {gap !== null && gap > 0 ? (
              <span className="block text-[11px] text-muted-foreground">{gap}% below ask</span>
            ) : null}
          </InfoItem>
          <InfoItem label="Approval">
            {offerApprovalLabels[price.offer_approval] ?? price.offer_approval}
          </InfoItem>
          <InfoItem label="Credited to booking">
            {detail.pickup.credit_amount !== null ? (
              <span className="text-emerald-700">{rupees(detail.pickup.credit_amount)}</span>
            ) : (
              'Not yet'
            )}
          </InfoItem>
        </div>
      </SectionCard>
      <SectionCard title="New car booking">
        {booking ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <InfoItem label="Booking">{booking.booking_number}</InfoItem>
            <InfoItem label="Car">{booking.vehicle ?? '—'}</InfoItem>
            <InfoItem label="Status">{booking.status.replaceAll('_', ' ').toLowerCase()}</InfoItem>
            <InfoItem label="Expected delivery">
              {dateOnly(booking.expected_delivery_date)}
            </InfoItem>
            <InfoItem label="Sales Consultant">{booking.consultant_name ?? '—'}</InfoItem>
            <InfoItem label="Delivery">
              {booking.delivery_status?.replaceAll('_', ' ').toLowerCase() ?? '—'}
            </InfoItem>
            <InfoItem label="Paid">{rupees(booking.payment?.paid ?? null)}</InfoItem>
            <InfoItem label="Balance">{rupees(booking.payment?.balance ?? null)}</InfoItem>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            Not booked yet. The exchange moves onto the booking once Sales books the new car; the
            old car can only be taken in after that.
          </p>
        )}
      </SectionCard>
      {detail.notes ? (
        <SectionCard title="Request note">
          <p className="whitespace-pre-wrap text-sm text-heading">{detail.notes}</p>
        </SectionCard>
      ) : null}
    </div>
  );
}

// Papers are ticked one at a time, so a run of paper updates by the same person within a quarter
// of an hour reads as one line listing every paper.
function mergePaperEvents(events: ExchangeEvent[]): ExchangeEvent[] {
  const merged: ExchangeEvent[] = [];
  for (const event of events) {
    const previous = merged.at(-1);
    if (
      previous &&
      event.event === 'papers_updated' &&
      previous.event === 'papers_updated' &&
      previous.actor_name === event.actor_name &&
      Math.abs(Date.parse(previous.created_at) - Date.parse(event.created_at)) <= 15 * 60_000
    ) {
      merged[merged.length - 1] = {
        ...previous,
        note: [event.note, previous.note].filter(Boolean).join(' · ') || null,
      };
      continue;
    }
    merged.push(event);
  }
  return merged;
}

function Timeline({ detail }: { detail: ExchangeCaseDetail }) {
  if (detail.events.length === 0)
    return <p className="p-6 text-center text-sm text-muted-foreground">Nothing recorded yet.</p>;
  return (
    <ol className="space-y-3 border-l border-slate-200 pl-4">
      {mergePaperEvents(detail.events).map((event) => (
        <li key={event.id} className="relative">
          <span className="absolute -left-[21px] top-1.5 size-2.5 rounded-full bg-primary" />
          <p className="text-sm font-medium text-heading">{exchangeEventLabel(event.event)}</p>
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
  detail: ExchangeCaseDetail;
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
  const valid = Boolean(date && !Number.isNaN(Date.parse(`${date}T${time || '10:00'}`)));
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title="Follow-up on this exchange"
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
      submitDisabled={!valid}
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
            placeholder="e.g. Customer will confirm the offer after talking to his wife"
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

function CloseCaseDialog({ detail, onClose }: { detail: ExchangeCaseDetail; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const close = useExchangeAction(closeExchangeCase, 'Exchange cancelled', onClose);
  const pickedUp = detail.status === 'PICKED_UP';
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title={`Cancel ${detail.case_number}`}
      description={
        pickedUp
          ? `The ${rupees(detail.pickup.credit_amount)} credit is taken off the booking and Sales is told. The old car goes back to the customer.`
          : 'The Sales Consultant is told. The Exchange Manager can reopen it later.'
      }
      size="md"
      destructive
      submitLabel="Cancel exchange"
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
            placeholder="e.g. Customer decided to sell the old car privately"
            onChange={(event) => setReason(event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}
