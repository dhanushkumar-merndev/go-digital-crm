'use client';

import { useQuery } from '@tanstack/react-query';
import {
  AlarmClock,
  ArrowRight,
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
import {
  caseStatusLabels,
  caseStatusVariant,
  closeRtoCase,
  fetchRtoCase,
  registrationTypeShort,
  rupees,
  updateRtoCaseWork,
  type RtoCaseDetail,
} from './rto-api';
import { AssignRtoCasesDialog } from './rto-assign-dialog';
import { RtoCaseDocuments } from './rto-case-documents';
import {
  InfoItem,
  SectionCard,
  dateOnly,
  dateTime,
  formatRegistration,
  rtoEventLabel,
  useRtoAction,
} from './rto-case-shared';
import { RtoDetailsCard, RtoFeesTab, RtoPlateRcTab, RtoVahanTab } from './rto-case-work';

type SheetTab = 'overview' | 'documents' | 'fees' | 'vahan' | 'plate' | 'timeline';

/** What the person should do next, in one line, from where the case is. */
export function rtoNextStep(detail: RtoCaseDetail): { text: string; tab: SheetTab } {
  const required = detail.documents.filter((doc) => doc.required);
  const missing = required.filter(
    (doc) => doc.status === 'MISSING' || doc.status === 'REJECTED',
  ).length;
  const toCheck = detail.documents.filter((doc) => doc.status === 'RECEIVED').length;
  if (detail.status === 'CANCELLED')
    return {
      text: detail.close_reason ? `Closed: ${detail.close_reason}` : 'Case closed',
      tab: 'timeline',
    };
  if (detail.status === 'COMPLETED') return { text: 'Registration complete', tab: 'vahan' };
  switch (detail.status) {
    case 'DOCUMENTS':
    case 'QUERY_RAISED':
      if (detail.status === 'QUERY_RAISED' && missing === 0 && toCheck === 0)
        return { text: 'Answer the RTO query and resubmit', tab: 'vahan' };
      if (!detail.office) return { text: 'Choose the RTO office', tab: 'overview' };
      if (toCheck > 0)
        return {
          text: `Check ${toCheck} uploaded paper${toCheck > 1 ? 's' : ''}`,
          tab: 'documents',
        };
      if (missing > 0)
        return { text: `Collect ${missing} paper${missing > 1 ? 's' : ''}`, tab: 'documents' };
      if (!detail.money.tax_paid_at) return { text: 'Pay road tax and fees on Vahan', tab: 'fees' };
      if (detail.blockers.length > 0)
        return { text: `Waiting on: ${detail.blockers[0]}`, tab: 'vahan' };
      return { text: 'Apply on Vahan', tab: 'vahan' };
    case 'SUBMITTED':
      return { text: 'Record the number when the RTO allots it', tab: 'vahan' };
    case 'TEMPORARY':
      return detail.registration_type === 'TEMPORARY'
        ? { text: 'Hand over the temporary registration', tab: 'vahan' }
        : { text: 'Get the permanent number before the temporary one ends', tab: 'vahan' };
    default: {
      const plate = detail.plate;
      if (!plate.ordered_at) return { text: 'Order the number plate', tab: 'plate' };
      if (!plate.fitted_at) return { text: 'Fit the number plate', tab: 'plate' };
      if (!plate.fitment_uploaded_at)
        return { text: 'Upload the plate fitment on Vahan', tab: 'plate' };
      if (detail.rc.handed_at) return { text: 'Registration complete', tab: 'plate' };
      if (detail.rc.received_at && !detail.rc.handed_at)
        return { text: 'Hand the RC card to the customer', tab: 'plate' };
      return { text: 'Wait for the RC card from the RTO', tab: 'plate' };
    }
  }
}

export function RtoCaseSheet({
  caseId,
  onClose,
  onChanged,
}: {
  caseId: string | null;
  onClose: () => void;
  onChanged?: () => void;
}) {
  const detail = useQuery({
    queryKey: ['rto-case', caseId],
    queryFn: ({ signal }) => fetchRtoCase(caseId!, signal),
    enabled: Boolean(caseId),
    retry: retryRpcRead,
  });
  return (
    <Sheet open={Boolean(caseId)} onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" className="flex w-full flex-col gap-0 p-0 sm:max-w-3xl">
        {detail.data && detail.data.id === caseId ? (
          <CaseBody
            key={detail.data.id}
            detail={detail.data}
            onChanged={onChanged}
            onClose={onClose}
          />
        ) : detail.isError ? (
          <>
            <SheetHeader className="border-b border-slate-100 px-6 py-4 pr-12">
              <SheetTitle>RTO case</SheetTitle>
              <SheetDescription>Could not be opened</SheetDescription>
            </SheetHeader>
            <div className="px-6 py-5">
              <ErrorState
                title="This case could not be opened"
                description="It may be in a branch you no longer cover, or it was removed. Refresh the list."
                reference="GDM-RTO-CASE"
                onRetry={() => void detail.refetch()}
                retrying={detail.isFetching}
              />
            </div>
          </>
        ) : (
          <>
            <SheetHeader className="border-b border-slate-100 px-6 py-4 pr-12">
              <SheetTitle>RTO case</SheetTitle>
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

function CaseBody({
  detail,
  onChanged,
  onClose,
}: {
  detail: RtoCaseDetail;
  onChanged?: () => void;
  onClose: () => void;
}) {
  const pathname = usePathname();
  const role = pathname.split('/')[1] ?? 'rto';
  const next = rtoNextStep(detail);
  const [tab, setTab] = useState<SheetTab>(() =>
    detail.status === 'CANCELLED' ? 'overview' : next.tab,
  );
  const [dialog, setDialog] = useState<'assign' | 'followup' | 'note' | 'close' | 'reopen' | null>(
    null,
  );
  const { permissions } = detail;
  const open = detail.status !== 'CANCELLED' && detail.status !== 'COMPLETED';
  const showNext = open && next.text !== 'Registration complete';
  const editable = permissions.can_work && open;
  const work = useRtoAction(
    updateRtoCaseWork,
    (input) =>
      ({
        TAKE: 'The case is yours',
        RELEASE: 'Back in the queue',
        ASSIGN: 'Assigned',
        NOTE: 'Note added',
        FOLLOWUP: 'Follow-up saved',
        PRIORITY: 'Priority changed',
        REOPEN: 'Case reopened',
      })[input.action],
    () => {
      setDialog(null);
      onChanged?.();
    },
  );
  const docsRequired = detail.documents.filter((doc) => doc.required);
  const docsDone = docsRequired.filter((doc) => doc.status === 'VERIFIED').length;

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
          {detail.cleared ? (
            <Badge variant="success" className="rounded px-2 py-0 text-[11px]">
              Cleared for delivery
            </Badge>
          ) : null}
          {detail.registration_type !== 'PERMANENT' ? (
            <Badge variant="violet" className="rounded px-2 py-0 text-[11px]">
              {registrationTypeShort[detail.registration_type]}
            </Badge>
          ) : null}
        </div>
        <SheetDescription>
          {detail.customer.name} · {detail.booking.vehicle ?? 'Car'} · {detail.branch_name} ·{' '}
          {detail.assigned_user_name ? `with ${detail.assigned_user_name}` : 'not taken yet'}
        </SheetDescription>
        {showNext ? (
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
          ariaLabel="Case sections"
          value={tab}
          onValueChange={setTab}
          className="[&_[role=tablist]]:gap-1 [&_button]:px-2.5"
          tabs={[
            { value: 'overview', label: 'Overview' },
            {
              value: 'documents',
              label: 'Documents',
              count: docsRequired.length ? docsRequired.length - docsDone || undefined : undefined,
            },
            { value: 'fees', label: 'Tax & fees' },
            { value: 'vahan', label: 'Vahan' },
            { value: 'plate', label: 'Plate & RC' },
            { value: 'timeline', label: 'Timeline' },
          ]}
        />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto bg-slate-50/40 px-6 py-5">
        {tab === 'overview' ? (
          <div className="space-y-5">
            <Overview detail={detail} role={role} editable={editable} />
            <RecordCustomFields type="RTO_CASE" recordId={detail.id} />
          </div>
        ) : null}
        {tab === 'documents' ? <RtoCaseDocuments detail={detail} editable={editable} /> : null}
        {tab === 'fees' ? <RtoFeesTab detail={detail} editable={editable} /> : null}
        {tab === 'vahan' ? <RtoVahanTab detail={detail} editable={editable} /> : null}
        {tab === 'plate' ? <RtoPlateRcTab detail={detail} editable={permissions.can_work} /> : null}
        {tab === 'timeline' ? <Timeline detail={detail} /> : null}
      </div>

      <SheetFooter className="flex-row flex-wrap items-center justify-end gap-2 border-t bg-slate-50/60 px-6 py-3.5">
        {!permissions.can_work && !permissions.can_take && open ? (
          <p className="mr-auto text-xs text-muted-foreground">
            {detail.assigned_user_name
              ? `${detail.assigned_user_name} is working this case. You can read it.`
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
            Take this case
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
              <Button variant="outline" size="icon" aria-label="More case actions">
                <MoreHorizontal className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => setDialog('note')}>Add note</DropdownMenuItem>
              {open ? (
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
                  {!['TEMPORARY', 'REGISTERED'].includes(detail.status) || permissions.is_lead ? (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        className="text-destructive"
                        onClick={() => setDialog('close')}
                      >
                        <XCircle className="size-4" />
                        Cancel case…
                      </DropdownMenuItem>
                    </>
                  ) : null}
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
        <AssignRtoCasesDialog
          cases={[detail]}
          branchId={detail.branch_id}
          onClose={() => setDialog(null)}
          onDone={() => {
            setDialog(null);
            onChanged?.();
          }}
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
          title={dialog === 'note' ? 'Add a note' : 'Reopen this case'}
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
        <CloseCaseDialog
          detail={detail}
          onClose={() => setDialog(null)}
          onDone={() => {
            setDialog(null);
            onChanged?.();
          }}
        />
      ) : null}
    </>
  );
}

function Overview({
  detail,
  role,
  editable,
}: {
  detail: RtoCaseDetail;
  role: string;
  editable: boolean;
}) {
  const { booking, customer, vahan, insurance, car } = detail;
  return (
    <div className="space-y-4">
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
      <SectionCard title="Booking and car">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <InfoItem label="Booking">{booking.booking_number}</InfoItem>
          <InfoItem label="Car">
            {[booking.vehicle, booking.color].filter(Boolean).join(' · ') || '—'}
          </InfoItem>
          <InfoItem label="Sales Consultant">{booking.consultant_name ?? '—'}</InfoItem>
          <InfoItem label="Chassis no.">
            {car.chassis_number ?? car.allocated?.chassis_number ?? 'Not allocated'}
          </InfoItem>
          <InfoItem label="Engine no.">
            {car.engine_number ?? car.allocated?.engine_number ?? '—'}
          </InfoItem>
          <InfoItem label="Insurance">
            {insurance?.insured
              ? `${insurance.insurer ?? 'Insured'} · ${insurance.policy_number ?? ''}`
              : 'Not insured yet'}
          </InfoItem>
          <InfoItem label="Booking value">{rupees(booking.total_value)}</InfoItem>
          <InfoItem label="Expected delivery">{dateOnly(booking.expected_delivery_date)}</InfoItem>
          <InfoItem label="Delivery">
            <span className="capitalize">
              {booking.delivery_status?.replaceAll('_', ' ').toLowerCase() ?? 'Not started'}
            </span>
          </InfoItem>
        </div>
      </SectionCard>
      <SectionCard title="Registration at a glance">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <InfoItem label="Stage">{caseStatusLabels[detail.status]}</InfoItem>
          <InfoItem label="Number">{formatRegistration(vahan.registration_number)}</InfoItem>
          <InfoItem label="Temporary">{vahan.tr_number ?? '—'}</InfoItem>
          <InfoItem label="Tax & fees paid">{rupees(detail.money.paid)}</InfoItem>
        </div>
      </SectionCard>
      <RtoDetailsCard detail={detail} editable={editable} />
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
    </div>
  );
}

function Timeline({ detail }: { detail: RtoCaseDetail }) {
  if (detail.events.length === 0)
    return <p className="p-6 text-center text-sm text-muted-foreground">Nothing recorded yet.</p>;
  return (
    <ol className="space-y-3 border-l border-slate-200 pl-4">
      {detail.events.map((event) => (
        <li key={event.id} className="relative">
          <span className="absolute -left-[21px] top-1.5 size-2.5 rounded-full bg-primary" />
          <p className="text-sm font-medium text-heading">{rtoEventLabel(event.event)}</p>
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
  detail: RtoCaseDetail;
  pending: boolean;
  onClose: () => void;
  onSubmit: (at: string | null, note: string | null) => void;
}) {
  const toLocal = (value: string | null) => {
    if (!value) {
      const now = new Date();
      const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString();
      return { date: local.slice(0, 10), time: '10:00' };
    }
    const date = new Date(value);
    const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString();
    return { date: local.slice(0, 10), time: local.slice(11, 16) };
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
      title="Follow-up on this case"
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
            placeholder="e.g. Chase the RTO about the pending number"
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

function CloseCaseDialog({
  detail,
  onClose,
  onDone,
}: {
  detail: RtoCaseDetail;
  onClose: () => void;
  onDone: () => void;
}) {
  const [reason, setReason] = useState('');
  const close = useRtoAction(closeRtoCase, 'Case cancelled', onDone);
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title={`Cancel ${detail.case_number}`}
      description={
        detail.status === 'TEMPORARY' || detail.status === 'REGISTERED'
          ? 'The car already has a number: cancel the registration with the RTO too. The Sales Consultant is told.'
          : 'The Sales Consultant is told. The RTO Manager can reopen it later.'
      }
      size="md"
      destructive
      submitLabel="Cancel case"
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
            placeholder="e.g. Booking cancelled; customer registers the car himself"
            onChange={(event) => setReason(event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}
