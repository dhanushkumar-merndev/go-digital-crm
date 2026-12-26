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
import {
  FormDialog,
  FormDialogCheckbox,
  FormDialogField,
  FormDialogSection,
} from '@/components/shared/form-dialog';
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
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
  applicantTypeLabels,
  caseStatusLabels,
  caseStatusVariant,
  closeFinanceCase,
  fetchFinanceCase,
  rupees,
  updateFinanceCaseWork,
  type FinanceCaseDetail,
} from './finance-api';
import { FinanceCaseApplications } from './finance-case-applications';
import { FinanceCaseDocuments } from './finance-case-documents';
import { FinanceCaseLoan } from './finance-case-loan';
import { FinanceCaseMoney } from './finance-case-money';
import {
  InfoItem,
  SectionCard,
  dateOnly,
  dateTime,
  financeEventLabel,
  useFinanceAction,
} from './finance-case-shared';
import { AssignCasesDialog } from './finance-assign-dialog';

type SheetTab = 'overview' | 'loan' | 'documents' | 'applications' | 'money' | 'timeline';

const closedStatuses = ['DISBURSED', 'REJECTED', 'CANCELLED'];

/** What the person should do next, in one line, from where the case is. */
export function financeNextStep(detail: FinanceCaseDetail): { text: string; tab: SheetTab } {
  const missing = detail.documents.filter(
    (doc) => doc.required && (doc.status === 'MISSING' || doc.status === 'REJECTED'),
  ).length;
  const toCheck = detail.documents.filter((doc) => doc.status === 'RECEIVED').length;
  const query = detail.applications.find((app) => app.status === 'QUERY_RAISED');
  switch (detail.status) {
    case 'DOCUMENTS_PENDING':
      if (toCheck > 0)
        return {
          text: `Check ${toCheck} uploaded document${toCheck > 1 ? 's' : ''}`,
          tab: 'documents',
        };
      if (missing > 0)
        return {
          text: `Collect ${missing} missing document${missing > 1 ? 's' : ''}`,
          tab: 'documents',
        };
      return { text: 'Documents are in — apply to a lender', tab: 'applications' };
    case 'APPLICATION_SUBMITTED':
    case 'UNDER_REVIEW':
      return { text: 'Waiting on the lender — record their answer', tab: 'applications' };
    case 'QUERY_RAISED':
      return { text: `Answer ${query?.lender_name ?? 'the lender'}'s query`, tab: 'applications' };
    case 'APPROVED':
      return detail.chosen_application_id
        ? { text: 'Get the DO from the bank', tab: 'money' }
        : { text: 'Choose the offer to go with', tab: 'applications' };
    case 'DO_RECEIVED':
      return { text: 'Finance cleared — record the disbursement when paid', tab: 'money' };
    case 'DISBURSED':
      return { text: 'Completed', tab: 'money' };
    default:
      return {
        text: detail.close_reason ? `Closed: ${detail.close_reason}` : 'Closed',
        tab: 'timeline',
      };
  }
}

export function FinanceCaseSheet({
  caseId,
  onClose,
  onChanged,
}: {
  caseId: string | null;
  onClose: () => void;
  onChanged?: () => void;
}) {
  const detail = useQuery({
    queryKey: ['finance-case', caseId],
    queryFn: ({ signal }) => fetchFinanceCase(caseId!, signal),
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
              <SheetTitle>Finance case</SheetTitle>
              <SheetDescription>Could not be opened</SheetDescription>
            </SheetHeader>
            <div className="px-6 py-5">
              <ErrorState
                title="This case could not be opened"
                description="It may be in a branch you no longer cover, or it was removed. Refresh the list."
                reference="GDM-FINANCE-CASE"
                onRetry={() => void detail.refetch()}
              />
            </div>
          </>
        ) : (
          <>
            <SheetHeader className="border-b border-slate-100 px-6 py-4 pr-12">
              <SheetTitle>Finance case</SheetTitle>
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
  detail: FinanceCaseDetail;
  onChanged?: () => void;
  onClose: () => void;
}) {
  const pathname = usePathname();
  const role = pathname.split('/')[1] ?? 'finance';
  const next = financeNextStep(detail);
  const [tab, setTab] = useState<SheetTab>(() =>
    closedStatuses.includes(detail.status) ? 'overview' : next.tab,
  );
  const [dialog, setDialog] = useState<'assign' | 'followup' | 'note' | 'close' | 'reopen' | null>(
    null,
  );
  const { permissions } = detail;
  const open = !closedStatuses.includes(detail.status);
  const editable = permissions.can_work && open;
  const work = useFinanceAction(
    updateFinanceCaseWork,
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
  const openQueries = detail.applications.filter((app) => app.status === 'QUERY_RAISED').length;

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
          {detail.finance_cleared ? (
            <Badge variant="success" className="rounded px-2 py-0 text-[11px]">
              Cleared for delivery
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
          ariaLabel="Case sections"
          value={tab}
          onValueChange={setTab}
          tabs={[
            { value: 'overview', label: 'Overview' },
            { value: 'loan', label: 'Loan' },
            {
              value: 'documents',
              label: 'Documents',
              count: docsRequired.length ? docsRequired.length - docsDone : undefined,
            },
            { value: 'applications', label: 'Lenders', count: openQueries || undefined },
            { value: 'money', label: 'DO & payout' },
            { value: 'timeline', label: 'Timeline' },
          ]}
        />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto bg-slate-50/40 px-6 py-5">
        {tab === 'overview' ? (
          <div className="space-y-5">
            <Overview detail={detail} role={role} />
            <RecordCustomFields type="FINANCE_CASE" recordId={detail.id} />
          </div>
        ) : null}
        {tab === 'loan' ? <FinanceCaseLoan detail={detail} editable={editable} /> : null}
        {tab === 'documents' ? <FinanceCaseDocuments detail={detail} editable={editable} /> : null}
        {tab === 'applications' ? (
          <FinanceCaseApplications detail={detail} editable={editable} />
        ) : null}
        {tab === 'money' ? <FinanceCaseMoney detail={detail} editable={editable} /> : null}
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
        {permissions.is_lead && !open && detail.status !== 'DISBURSED' ? (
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
                  <DropdownMenuSeparator />
                  <DropdownMenuItem className="text-destructive" onClick={() => setDialog('close')}>
                    <XCircle className="size-4" />
                    Close case…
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
        <AssignCasesDialog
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

function Overview({ detail, role }: { detail: FinanceCaseDetail; role: string }) {
  const { booking, customer, loan } = detail;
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
      <SectionCard title="Booking">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <InfoItem label="Booking">{booking.booking_number}</InfoItem>
          <InfoItem label="Car">
            {[booking.vehicle, booking.color].filter(Boolean).join(' · ') || '—'}
          </InfoItem>
          <InfoItem label="Sales Consultant">{booking.consultant_name ?? '—'}</InfoItem>
          <InfoItem label="Booked on">{dateOnly(booking.created_at)}</InfoItem>
          <InfoItem label="Expected delivery">{dateOnly(booking.expected_delivery_date)}</InfoItem>
          <InfoItem label="Booking stage">
            <span className="capitalize">{booking.status.replaceAll('_', ' ').toLowerCase()}</span>
          </InfoItem>
        </div>
      </SectionCard>
      <SectionCard title="Loan at a glance">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <InfoItem label="Applicant">{applicantTypeLabels[loan.applicant_type]}</InfoItem>
          <InfoItem label="On-road price">{rupees(loan.on_road_price)}</InfoItem>
          <InfoItem label="Loan">{rupees(loan.loan_amount)}</InfoItem>
          <InfoItem label="Customer pays">{rupees(loan.margin_money)}</InfoItem>
          <InfoItem label="EMI">{rupees(loan.emi)}</InfoItem>
          <InfoItem label="Tenure">
            {loan.tenure_months ? `${loan.tenure_months} months` : '—'}
          </InfoItem>
          <InfoItem label="Credit score">{loan.credit_score ?? '—'}</InfoItem>
          <InfoItem label="FOIR">
            {loan.foir_percent === null ? '—' : `${loan.foir_percent}%`}
          </InfoItem>
        </div>
      </SectionCard>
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

function Timeline({ detail }: { detail: FinanceCaseDetail }) {
  if (detail.events.length === 0)
    return <p className="p-6 text-center text-sm text-muted-foreground">Nothing recorded yet.</p>;
  return (
    <ol className="space-y-3 border-l border-slate-200 pl-4">
      {detail.events.map((event) => (
        <li key={event.id} className="relative">
          <span className="absolute -left-[21px] top-1.5 size-2.5 rounded-full bg-primary" />
          <p className="text-sm font-medium text-heading">
            {financeEventLabel(event.event)}
            {event.to_status && event.from_status !== event.to_status && event.event === 'status'
              ? `: ${caseStatusLabels[event.to_status as keyof typeof caseStatusLabels] ?? event.to_status}`
              : ''}
          </p>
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
  detail: FinanceCaseDetail;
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
            placeholder="e.g. Call HDFC for sanction letter"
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
  detail: FinanceCaseDetail;
  onClose: () => void;
  onDone: () => void;
}) {
  const [outcome, setOutcome] = useState<'REJECTED' | 'CANCELLED'>('REJECTED');
  const [reason, setReason] = useState('');
  const [notNeeded, setNotNeeded] = useState(false);
  const close = useFinanceAction(closeFinanceCase, 'Case closed', onDone);
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title={`Close ${detail.case_number}`}
      description="The Sales Consultant is told. A Finance Manager can reopen it later."
      size="md"
      destructive
      submitLabel="Close case"
      pending={close.isPending}
      submitDisabled={reason.trim().length < 5}
      onSubmit={(event) => {
        event.preventDefault();
        close.mutate({
          caseId: detail.id,
          version: detail.version,
          outcome,
          reason: reason.trim(),
          financeNotNeeded: notNeeded,
        });
      }}
    >
      <FormDialogSection title="Outcome" columns={1}>
        <FormDialogField label="How it ended" required>
          <Select value={outcome} onValueChange={(value) => setOutcome(value as typeof outcome)}>
            <SelectTrigger className="w-full" aria-label="Outcome">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="REJECTED">Loan not possible (every lender said no)</SelectItem>
              <SelectItem value="CANCELLED">Not needed any more</SelectItem>
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Reason" required>
          <Textarea
            value={reason}
            maxLength={500}
            placeholder={
              outcome === 'REJECTED'
                ? 'e.g. Low CIBIL — HDFC, SBI and Kotak declined'
                : 'e.g. Customer paying in full'
            }
            onChange={(event) => setReason(event.target.value)}
          />
        </FormDialogField>
        <FormDialogCheckbox
          checked={notNeeded}
          onCheckedChange={setNotNeeded}
          label="Customer will pay without a loan"
          description="Turns off “finance required” on the booking so the case is not opened again."
        />
      </FormDialogSection>
    </FormDialog>
  );
}
