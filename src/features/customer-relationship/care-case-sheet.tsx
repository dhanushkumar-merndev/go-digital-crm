'use client';

import { useQuery } from '@tanstack/react-query';
import {
  AlarmClock,
  ArrowRight,
  Building2,
  CheckCircle2,
  Hand,
  MoreHorizontal,
  RotateCcw,
  Undo2,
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
import { Checkbox } from '@/components/ui/checkbox';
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
import { cn } from '@/lib/utils';
import {
  caseChannelLabels,
  casePriorities,
  casePriorityLabels,
  caseTypeLabels,
  closeCareCase,
  departmentLabels,
  departments,
  fetchCareCase,
  isOpenCase,
  replyCareCaseDepartment,
  resolveCareCase,
  rootCauseLabels,
  rootCauses,
  sendCareCaseToDepartment,
  updateCareCaseWork,
  type CareCaseChannel,
  type CareCaseDetail,
  type CareDepartment,
  type RootCause,
} from './customer-relationship-api';
import { AssignCareDialog } from './care-assign-dialog';
import { TextDialog } from './care-call-sheet';
import {
  CareTimeline,
  CaseStatusBadge,
  InfoItem,
  PriorityBadge,
  ScoreChip,
  SectionCard,
  dateOnly,
  dateTime,
  deadlineLabel,
  isPast,
  useCareAction,
} from './customer-relationship-shared';

type SheetTab = 'overview' | 'department' | 'calls' | 'timeline';

/** What to do next, in one line. */
function nextStep(detail: CareCaseDetail): { text: string; tab: SheetTab } {
  const dept = detail.department;
  switch (detail.status) {
    case 'CLOSED':
      return { text: detail.close_reason ?? 'Closed', tab: 'timeline' };
    case 'RESOLVED':
      return { text: 'Resolved with the customer. Close the case.', tab: 'overview' };
    case 'WITH_DEPARTMENT':
      return {
        text: detail.permissions.is_department_manager
          ? 'Reply to the Customer Relationship team and say when it is done from your side'
          : `Waiting for ${dept.label ?? 'the department'}${dept.reply ? ' (they replied, not done yet)' : ''}`,
        tab: 'department',
      };
    case 'NEW':
      return { text: 'Take the case and call the customer', tab: 'overview' };
    case 'IN_PROGRESS':
      if (dept.done_at)
        return {
          text: `${dept.label} has acted: call the customer and resolve if they are satisfied`,
          tab: 'department',
        };
      return {
        text: 'Call the customer; send it to the department that must act, or resolve it',
        tab: 'overview',
      };
  }
}

export function CareCaseSheet({ caseId, onClose }: { caseId: string | null; onClose: () => void }) {
  const detail = useQuery({
    queryKey: ['care-case', caseId],
    queryFn: ({ signal }) => fetchCareCase(caseId!, signal),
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
              <SheetTitle>Customer case</SheetTitle>
              <SheetDescription>Could not be opened</SheetDescription>
            </SheetHeader>
            <div className="px-6 py-5">
              <ErrorState
                title="This case could not be opened"
                description="It may be in a branch you no longer cover, or it is no longer with your department."
                reference="GDM-CARE-CASE"
                onRetry={() => void detail.refetch()}
                retrying={detail.isFetching}
              />
            </div>
          </>
        ) : (
          <>
            <SheetHeader className="border-b border-slate-100 px-6 py-4 pr-12">
              <SheetTitle>Customer case</SheetTitle>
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

type Dialog =
  'assign' | 'department' | 'resolve' | 'close' | 'reopen' | 'note' | 'followup' | 'recall' | null;

function CaseBody({ detail, onClose }: { detail: CareCaseDetail; onClose: () => void }) {
  const pathname = usePathname();
  const role = pathname.split('/')[1] ?? 'customer-care';
  const next = nextStep(detail);
  const [tab, setTab] = useState<SheetTab>(next.tab);
  const [dialog, setDialog] = useState<Dialog>(null);
  const { permissions } = detail;
  const open = isOpenCase(detail.status);
  const deskOnly = permissions.is_desk;
  const work = useCareAction(
    updateCareCaseWork,
    (input) =>
      ({
        TAKE: 'The case is yours',
        RELEASE: 'Back in the queue',
        ASSIGN: 'Assigned',
        NOTE: 'Note added',
        FOLLOWUP: 'Follow-up saved',
        PRIORITY: 'Priority changed',
        RECALL: 'Called back from the department',
        REOPEN: 'Case reopened',
      })[input.action],
    () => setDialog(null),
  );
  const closeCase = useCareAction(closeCareCase, 'Case closed');
  const late = open && isPast(detail.sla_due_at);
  return (
    <>
      <SheetHeader className="border-b border-slate-100 px-6 py-4 pr-12">
        <div className="flex flex-wrap items-center gap-2">
          <SheetTitle>{detail.case_number}</SheetTitle>
          <CaseStatusBadge status={detail.status} stage={detail.stage} />
          <PriorityBadge priority={detail.priority} />
          {detail.escalated_at && open ? (
            <Badge variant="orange" className="rounded px-2 py-0 text-[11px]">
              With Sales Manager
            </Badge>
          ) : null}
        </div>
        <SheetDescription>
          {caseTypeLabels[detail.case_type] ?? detail.case_type} · {detail.customer.name} ·{' '}
          {detail.branch_name} ·{' '}
          {detail.assigned_user_name ? `with ${detail.assigned_user_name}` : 'not taken yet'}
        </SheetDescription>
        <button
          type="button"
          onClick={() => setTab(next.tab)}
          className={cn(
            'mt-2 flex w-full items-center gap-2 rounded-lg border px-3 py-2 text-left text-xs',
            !open
              ? 'border-slate-200 bg-slate-50 text-slate-700'
              : late
                ? 'border-rose-200 bg-rose-50/70 text-rose-900'
                : 'border-blue-200 bg-blue-50/70 text-blue-900 hover:bg-blue-50',
          )}
        >
          <ArrowRight className="size-3.5 shrink-0" />
          <span className="font-medium">{open ? 'Next:' : 'Done:'}</span> {next.text}
          {open ? (
            <span className="ml-auto shrink-0 tabular-nums">
              Deadline {deadlineLabel(detail.sla_due_at)}
            </span>
          ) : null}
        </button>
      </SheetHeader>

      <div className="border-b px-6">
        <UnderlineTabs
          ariaLabel="Case sections"
          value={tab}
          onValueChange={setTab}
          className="[&_[role=tablist]]:gap-1 [&_button]:px-2.5"
          tabs={[
            { value: 'overview', label: 'Overview' },
            { value: 'department', label: 'Department' },
            ...(deskOnly ? [{ value: 'calls' as const, label: 'Calls & feedback' }] : []),
            { value: 'timeline', label: 'Timeline', count: detail.events.length || undefined },
          ]}
        />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto bg-slate-50/40 px-6 py-5">
        {tab === 'overview' ? (
          <div className="space-y-5">
            <Overview detail={detail} role={role} onNavigate={setTab} />
            <RecordCustomFields type="CARE_CASE" recordId={detail.id} />
          </div>
        ) : null}
        {tab === 'department' ? (
          <DepartmentPanel detail={detail} onSend={() => setDialog('department')} />
        ) : null}
        {tab === 'calls' ? <CallsAndFeedback detail={detail} role={role} /> : null}
        {tab === 'timeline' ? <CareTimeline events={detail.events} /> : null}
      </div>

      <SheetFooter className="flex-row flex-wrap items-center justify-end gap-2 border-t bg-slate-50/60 px-6 py-3.5">
        {!deskOnly ? (
          <p className="mr-auto text-xs text-muted-foreground">
            The Customer Relationship team owns this case. You can reply in the Department tab.
          </p>
        ) : !permissions.can_work && !permissions.can_take && open ? (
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
        {permissions.can_work && (detail.status === 'NEW' || detail.status === 'IN_PROGRESS') ? (
          <>
            <Button variant="outline" onClick={() => setDialog('department')}>
              <Building2 className="size-4" />
              Send to department
            </Button>
            <Button onClick={() => setDialog('resolve')}>
              <CheckCircle2 className="size-4" />
              Resolve
            </Button>
          </>
        ) : null}
        {permissions.can_work && detail.status === 'WITH_DEPARTMENT' ? (
          <Button variant="outline" onClick={() => setDialog('recall')}>
            <Undo2 className="size-4" />
            Call back from department
          </Button>
        ) : null}
        {permissions.can_close && detail.status === 'RESOLVED' ? (
          <Button
            onClick={() =>
              // A complaint resolved before root causes were asked gets one before it closes.
              detail.case_type === 'COMPLAINT' && !detail.root_cause
                ? setDialog('close')
                : closeCase.mutate({ caseId: detail.id, version: detail.version, reason: null })
            }
            disabled={closeCase.isPending}
          >
            <CheckCircle2 className="size-4" />
            Close case
          </Button>
        ) : null}
        {permissions.can_reopen && !open ? (
          <Button variant="outline" onClick={() => setDialog('reopen')}>
            <RotateCcw className="size-4" />
            Reopen
          </Button>
        ) : null}
        {permissions.can_work && deskOnly ? (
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
                  <DropdownMenuItem onClick={() => setDialog('followup')}>
                    <AlarmClock className="size-4" />
                    {detail.next_followup_at
                      ? `Follow-up ${dateTime(detail.next_followup_at)}`
                      : 'Set a follow-up'}
                  </DropdownMenuItem>
                  {casePriorities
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
                        Priority: {casePriorityLabels[priority].toLowerCase()}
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
                  {permissions.is_lead ? (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        className="text-destructive"
                        onClick={() => setDialog('close')}
                      >
                        <XCircle className="size-4" />
                        Close without the customer…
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
        <AssignCareDialog
          kind="case"
          items={[{ id: detail.id, number: detail.case_number }]}
          branchId={detail.branch_id}
          onClose={() => setDialog(null)}
          onDone={() => setDialog(null)}
        />
      ) : null}
      {dialog === 'department' ? (
        <SendToDepartmentDialog detail={detail} onClose={() => setDialog(null)} />
      ) : null}
      {dialog === 'resolve' ? (
        <ResolveDialog detail={detail} onClose={() => setDialog(null)} />
      ) : null}
      {dialog === 'close' ? <CloseDialog detail={detail} onClose={() => setDialog(null)} /> : null}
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
      {dialog === 'note' || dialog === 'reopen' || dialog === 'recall' ? (
        <TextDialog
          title={
            dialog === 'note'
              ? 'Add a note'
              : dialog === 'reopen'
                ? 'Reopen this case'
                : 'Call the case back from the department'
          }
          label={dialog === 'note' ? 'Note' : 'Why'}
          submitLabel={
            dialog === 'note' ? 'Add note' : dialog === 'reopen' ? 'Reopen' : 'Call back'
          }
          minLength={dialog === 'reopen' ? 5 : 2}
          placeholder={
            dialog === 'reopen'
              ? 'e.g. Customer called again: the RC still has a spelling mistake'
              : undefined
          }
          pending={work.isPending}
          onClose={() => setDialog(null)}
          onSubmit={(text) =>
            work.mutate({
              caseId: detail.id,
              version: detail.version,
              action: dialog === 'note' ? 'NOTE' : dialog === 'reopen' ? 'REOPEN' : 'RECALL',
              note: text,
            })
          }
        />
      ) : null}
    </>
  );
}

function Overview({
  detail,
  role,
  onNavigate,
}: {
  detail: CareCaseDetail;
  role: string;
  onNavigate: (tab: SheetTab) => void;
}) {
  const { customer, booking } = detail;
  const steps: Array<{ label: string; done: boolean; when: string | null; tab: SheetTab }> = [
    { label: 'Opened', done: true, when: detail.created_at, tab: 'overview' },
    {
      label: 'Department',
      done: Boolean(detail.department.sent_at || detail.status === 'WITH_DEPARTMENT'),
      when: detail.department.sent_at ?? null,
      tab: 'department',
    },
    {
      label: 'Resolved',
      done: Boolean(detail.resolved_at),
      when: detail.resolved_at,
      tab: 'overview',
    },
    { label: 'Closed', done: Boolean(detail.closed_at), when: detail.closed_at, tab: 'timeline' },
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
        <ol className="grid grid-cols-2 gap-2 sm:grid-cols-4">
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
                  {step.done && step.when
                    ? dateTime(step.when).split(',')[0]
                    : step.done
                      ? 'Yes'
                      : 'Pending'}
                </span>
              </button>
            </li>
          ))}
        </ol>
      </SectionCard>
      <SectionCard title="What happened">
        <p className="text-sm font-medium text-heading">{detail.subject}</p>
        {detail.description ? (
          <p className="mt-1.5 whitespace-pre-line text-sm text-slate-700">{detail.description}</p>
        ) : null}
        <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <InfoItem label="About">{detail.category ?? '—'}</InfoItem>
          <InfoItem label="Came in by">
            {detail.channel
              ? (caseChannelLabels[detail.channel as CareCaseChannel] ?? detail.channel)
              : '—'}
          </InfoItem>
          <InfoItem label="Opened">{dateTime(detail.created_at)}</InfoItem>
          <InfoItem label="Opened by">{detail.created_by_name ?? 'Automatically'}</InfoItem>
          <InfoItem label="Priority">
            {casePriorityLabels[detail.priority as keyof typeof casePriorityLabels] ??
              detail.priority}
          </InfoItem>
          <InfoItem label="Deadline">
            <span
              className={cn(
                isOpenCase(detail.status) && isPast(detail.sla_due_at) && 'text-rose-700',
              )}
            >
              {dateTime(detail.sla_due_at)}
            </span>
          </InfoItem>
          {detail.next_followup_at ? (
            <InfoItem label="Follow-up">
              {dateTime(detail.next_followup_at)}
              {detail.followup_note ? ` · ${detail.followup_note}` : ''}
            </InfoItem>
          ) : null}
          {detail.reopened_count > 0 ? (
            <InfoItem label="Reopened">{`${detail.reopened_count} ${detail.reopened_count === 1 ? 'time' : 'times'}`}</InfoItem>
          ) : null}
        </div>
      </SectionCard>
      {detail.escalation ? (
        <SectionCard title="Escalated to the Sales Manager">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <InfoItem label="When">{dateTime(detail.escalated_at)}</InfoItem>
            <InfoItem label="With">
              {detail.escalation.assigned_user_name ?? 'Sales Manager'}
            </InfoItem>
            <InfoItem label="Status">
              {detail.escalation.status === 'OPEN' ? 'Open' : 'Answered'}
            </InfoItem>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            The case stayed open past twice its deadline. The Sales Manager sees it in Escalations;
            you still call the customer and close it.
          </p>
        </SectionCard>
      ) : null}
      {detail.resolution || detail.close_reason ? (
        <SectionCard title={detail.status === 'CLOSED' ? 'Closed' : 'Resolution'}>
          <p className="whitespace-pre-line text-sm text-slate-700">
            {detail.resolution ?? detail.close_reason}
          </p>
          <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
            <InfoItem label="Resolved">
              {detail.resolved_at
                ? `${dateTime(detail.resolved_at)} · ${detail.resolved_by_name ?? ''}`
                : '—'}
            </InfoItem>
            <InfoItem label="Customer satisfied">
              {detail.customer_confirmed === true
                ? 'Yes'
                : detail.customer_confirmed === false
                  ? 'No'
                  : '—'}
            </InfoItem>
            {detail.closed_at ? (
              <InfoItem label="Closed">{`${dateTime(detail.closed_at)} · ${detail.closed_by_name ?? ''}`}</InfoItem>
            ) : null}
            {detail.root_cause_label ? (
              <InfoItem label="Root cause">{detail.root_cause_label}</InfoItem>
            ) : null}
            {detail.corrective_action ? (
              <InfoItem label="So it does not happen again" className="col-span-2 sm:col-span-3">
                {detail.corrective_action}
              </InfoItem>
            ) : null}
          </div>
        </SectionCard>
      ) : null}
      <SectionCard
        title="Customer"
        action={
          detail.permissions.is_desk ? (
            <Link
              href={customerDetailHref(role, customer.id)}
              className="text-xs font-medium text-primary hover:underline"
            >
              Customer 360
            </Link>
          ) : null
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
          {booking ? (
            <>
              <InfoItem label="Car">{booking.car ?? '—'}</InfoItem>
              <InfoItem label="Booking">{booking.booking_number ?? '—'}</InfoItem>
              <InfoItem label="Sales Consultant">{booking.consultant_name ?? '—'}</InfoItem>
            </>
          ) : null}
        </div>
      </SectionCard>
    </div>
  );
}

function DepartmentPanel({ detail, onSend }: { detail: CareCaseDetail; onSend: () => void }) {
  const dept = detail.department;
  const { permissions } = detail;
  return (
    <div className="space-y-4">
      {dept.sent_at ? (
        <SectionCard
          title={`Asked ${dept.label ?? 'the department'}`}
          action={
            dept.done_at ? (
              <Badge variant="success" className="rounded px-2 py-0 text-[11px]">
                Done from their side
              </Badge>
            ) : detail.status === 'WITH_DEPARTMENT' ? (
              <Badge variant="violet" className="rounded px-2 py-0 text-[11px]">
                Waiting for them
              </Badge>
            ) : null
          }
        >
          <p className="whitespace-pre-line text-sm text-slate-700">{dept.note}</p>
          <p className="mt-2 text-[11px] text-muted-foreground">
            {dept.sent_by_name ?? 'Customer Relationship'} · {dateTime(dept.sent_at)}
            {dept.managers.length > 0 ? ` · told ${dept.managers.join(', ')}` : ''}
          </p>
          {dept.reply ? (
            <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
              <p className="text-xs font-medium text-heading">Reply</p>
              <p className="mt-1 whitespace-pre-line text-sm text-slate-700">{dept.reply}</p>
              <p className="mt-1 text-[11px] text-muted-foreground">
                {dept.replied_by_name ?? ''} · {dateTime(dept.replied_at)}
              </p>
            </div>
          ) : null}
        </SectionCard>
      ) : (
        <SectionCard title="Department">
          <p className="text-sm text-muted-foreground">
            {dept.code
              ? `${dept.label} should act on this, but it has not been sent to them yet.`
              : 'Not sent to any department. Send it when someone else must act (an RC, a loan paper, a refund).'}
          </p>
          {permissions.can_work && (detail.status === 'NEW' || detail.status === 'IN_PROGRESS') ? (
            <Button variant="outline" size="sm" className="mt-3" onClick={onSend}>
              <Building2 className="size-3.5" />
              Send to department
            </Button>
          ) : null}
        </SectionCard>
      )}
      {permissions.can_reply ? <ReplyForm detail={detail} /> : null}
    </div>
  );
}

function ReplyForm({ detail }: { detail: CareCaseDetail }) {
  const [reply, setReply] = useState('');
  const [done, setDone] = useState(true);
  const send = useCareAction(
    replyCareCaseDepartment,
    (input) =>
      input.done ? 'Reply sent; the case is back with Customer Relationship' : 'Reply sent',
    () => setReply(''),
  );
  return (
    <SectionCard title="Your reply">
      <Textarea
        value={reply}
        maxLength={4000}
        onChange={(event) => setReply(event.target.value)}
        placeholder="What was done or what will be done, and by when. e.g. RC couriered today, AWB 12345; customer gets it Friday."
      />
      <label className="mt-3 flex items-center gap-2 text-sm text-heading">
        <Checkbox checked={done} onCheckedChange={(checked) => setDone(Boolean(checked))} />
        Done from our side: Customer Relationship can call the customer now
      </label>
      <div className="mt-3 flex justify-end">
        <Button
          disabled={reply.trim().length < 5 || send.isPending}
          onClick={() =>
            send.mutate({ caseId: detail.id, version: detail.version, reply: reply.trim(), done })
          }
        >
          {send.isPending ? 'Sending…' : 'Send reply'}
        </Button>
      </div>
    </SectionCard>
  );
}

function CallsAndFeedback({ detail, role }: { detail: CareCaseDetail; role: string }) {
  const source = detail.source_call;
  const answers = source?.answers ?? {};
  return (
    <div className="space-y-4">
      {source ? (
        <SectionCard
          title={`Opened from ${source.call_type_label} (${source.call_number})`}
          action={<ScoreChip score={source.score} />}
        >
          <ol className="space-y-1.5">
            {source.questions.map((question) => {
              const answer = answers[question.code];
              if (answer === undefined) return null;
              const unhappy =
                (question.answer_type === 'YES_NO' && answer === question.unhappy_answer) ||
                (question.answer_type === 'RATING' && typeof answer === 'number' && answer <= 2);
              return (
                <li key={question.code} className="flex justify-between gap-4 text-sm">
                  <span className="text-slate-700">{question.label}</span>
                  <span
                    className={cn(
                      'shrink-0 font-medium',
                      unhappy ? 'text-rose-700' : 'text-heading',
                    )}
                  >
                    {answer === 'YES'
                      ? 'Yes'
                      : answer === 'NO'
                        ? 'No'
                        : question.answer_type === 'RATING'
                          ? `${answer}/5`
                          : String(answer)}
                  </span>
                </li>
              );
            })}
          </ol>
          {source.remarks ? (
            <p className="mt-2 rounded-md bg-slate-50 px-3 py-2 text-xs text-slate-700">
              {source.remarks}
            </p>
          ) : null}
          <Link
            href={`/${role}/follow-ups?view=ALL&call=${source.id}`}
            className="mt-2 inline-block text-xs font-medium text-primary hover:underline"
          >
            Open the call
          </Link>
        </SectionCard>
      ) : null}
      {detail.source_feedback ? (
        <SectionCard title="Opened from the feedback form">
          <div className="grid grid-cols-2 gap-3">
            <InfoItem label="Rating">
              {detail.source_feedback.rating ? `${detail.source_feedback.rating} ★` : '—'}
            </InfoItem>
            <InfoItem label="Filled">{dateTime(detail.source_feedback.submitted_at)}</InfoItem>
            {detail.source_feedback.comments ? (
              <InfoItem label="Their words" className="col-span-2">
                {detail.source_feedback.comments}
              </InfoItem>
            ) : null}
          </div>
        </SectionCard>
      ) : null}
      <SectionCard title="Calls to this customer">
        {detail.customer_calls.length === 0 ? (
          <p className="text-sm text-muted-foreground">No follow-up calls yet.</p>
        ) : (
          <ul className="space-y-1.5">
            {detail.customer_calls.map((item) => (
              <li key={item.id} className="flex items-center justify-between gap-3 text-sm">
                <Link
                  href={`/${role}/follow-ups?view=ALL&call=${item.id}`}
                  className="min-w-0 truncate text-primary hover:underline"
                >
                  {item.call_type_label} · {dateOnly(item.due_on)}
                </Link>
                <span className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                  {item.status.toLowerCase()}
                  {item.score != null ? <ScoreChip score={item.score} /> : null}
                </span>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>
    </div>
  );
}

// ------------------------------------------------------------------ dialogs
function SendToDepartmentDialog({
  detail,
  onClose,
}: {
  detail: CareCaseDetail;
  onClose: () => void;
}) {
  const [department, setDepartment] = useState<CareDepartment | ''>(detail.department.code ?? '');
  const [note, setNote] = useState('');
  const send = useCareAction(sendCareCaseToDepartment, 'Sent to the department', onClose);
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Send to the department"
      description="Their manager is told at once and replies in this case. You stay the owner and call the customer when they are done."
      size="md"
      submitLabel="Send"
      pending={send.isPending}
      submitDisabled={!department || note.trim().length < 5}
      onSubmit={(event) => {
        event.preventDefault();
        if (department)
          send.mutate({
            caseId: detail.id,
            version: detail.version,
            department,
            note: note.trim(),
          });
      }}
    >
      <FormDialogSection title="Who must act" columns={1}>
        <FormDialogField label="Department" required>
          <Select
            value={department}
            onValueChange={(value) => setDepartment(value as CareDepartment)}
          >
            <SelectTrigger className="w-full [&>span]:truncate" aria-label="Department">
              <SelectValue placeholder="Pick the department" />
            </SelectTrigger>
            <SelectContent>
              {departments.map((value) => (
                <SelectItem key={value} value={value}>
                  {departmentLabels[value]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="What they must do" required>
          <Textarea
            value={note}
            maxLength={2000}
            onChange={(event) => setNote(event.target.value)}
            placeholder="e.g. Customer has not received the RC after 45 days. Please check with the RTO agent and share the courier details."
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

function ResolveDialog({ detail, onClose }: { detail: CareCaseDetail; onClose: () => void }) {
  const [resolution, setResolution] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const complaint = detail.case_type === 'COMPLAINT';
  const [rootCause, setRootCause] = useState<RootCause | ''>('');
  const [action, setAction] = useState('');
  const resolve = useCareAction(resolveCareCase, 'Resolved', onClose);
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Resolve with the customer"
      description="Call the customer first. Resolve only when they say they are satisfied."
      size="md"
      submitLabel="Resolve"
      pending={resolve.isPending}
      submitDisabled={resolution.trim().length < 5 || !confirmed || (complaint && !rootCause)}
      onSubmit={(event) => {
        event.preventDefault();
        resolve.mutate({
          caseId: detail.id,
          version: detail.version,
          resolution: resolution.trim(),
          customerConfirmed: confirmed,
          rootCause: rootCause || null,
          correctiveAction: action.trim() || null,
        });
      }}
    >
      <FormDialogSection title="Resolution" columns={1}>
        <FormDialogField label="What was done" required>
          <Textarea
            value={resolution}
            maxLength={4000}
            onChange={(event) => setResolution(event.target.value)}
            placeholder="e.g. RC delivered on 18 Dec; customer confirmed on call."
          />
        </FormDialogField>
        <label className="flex items-center gap-2 text-sm text-heading">
          <Checkbox
            checked={confirmed}
            onCheckedChange={(checked) => setConfirmed(Boolean(checked))}
          />
          I spoke to {detail.customer.name} and they are satisfied
        </label>
      </FormDialogSection>
      {complaint ? (
        <RootCauseFields
          rootCause={rootCause}
          onRootCause={setRootCause}
          action={action}
          onAction={setAction}
        />
      ) : null}
    </FormDialog>
  );
}

/** Why the complaint happened and what changes so it does not happen again. */
function RootCauseFields({
  rootCause,
  onRootCause,
  action,
  onAction,
}: {
  rootCause: RootCause | '';
  onRootCause: (value: RootCause) => void;
  action: string;
  onAction: (value: string) => void;
}) {
  return (
    <FormDialogSection title="Why it happened" columns={1}>
      <FormDialogField label="Root cause" required>
        <Select value={rootCause} onValueChange={(value) => onRootCause(value as RootCause)}>
          <SelectTrigger className="w-full" aria-label="Root cause">
            <SelectValue placeholder="Choose the root cause" />
          </SelectTrigger>
          <SelectContent>
            {rootCauses.map((value) => (
              <SelectItem key={value} value={value}>
                {rootCauseLabels[value]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </FormDialogField>
      <FormDialogField label="What changes so it does not happen again" optional>
        <Textarea
          value={action}
          maxLength={2000}
          onChange={(event) => onAction(event.target.value)}
          placeholder="e.g. RTO desk now shares the RC courier number with the customer the day it is sent"
        />
      </FormDialogField>
    </FormDialogSection>
  );
}

function CloseDialog({ detail, onClose }: { detail: CareCaseDetail; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const resolved = detail.status === 'RESOLVED';
  const needsCause = detail.case_type === 'COMPLAINT' && !detail.root_cause;
  const [rootCause, setRootCause] = useState<RootCause | ''>('');
  const [action, setAction] = useState('');
  const close = useCareAction(closeCareCase, 'Case closed', onClose);
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={resolved ? 'Close the case' : 'Close without the customer’s confirmation'}
      description={
        resolved
          ? 'The customer confirmed it is resolved. Record why the complaint happened before closing.'
          : 'Only the Customer Relationship Manager can do this. The reason is on the timeline and in the reports.'
      }
      size="md"
      submitLabel="Close case"
      pending={close.isPending}
      submitDisabled={(!resolved && reason.trim().length < 5) || (needsCause && !rootCause)}
      onSubmit={(event) => {
        event.preventDefault();
        close.mutate({
          caseId: detail.id,
          version: detail.version,
          reason: resolved ? null : reason.trim(),
          rootCause: rootCause || null,
          correctiveAction: action.trim() || null,
        });
      }}
    >
      {resolved ? null : (
        <FormDialogSection title="Reason" columns={1}>
          <FormDialogField label="Why it is closed" required>
            <Textarea
              value={reason}
              maxLength={500}
              onChange={(event) => setReason(event.target.value)}
              placeholder="e.g. Customer not reachable for 3 weeks after the fix; duplicate of CR-00042"
            />
          </FormDialogField>
        </FormDialogSection>
      )}
      {needsCause ? (
        <RootCauseFields
          rootCause={rootCause}
          onRootCause={setRootCause}
          action={action}
          onAction={setAction}
        />
      ) : null}
    </FormDialog>
  );
}

function FollowupDialog({
  detail,
  pending,
  onClose,
  onSubmit,
}: {
  detail: CareCaseDetail;
  pending: boolean;
  onClose: () => void;
  onSubmit: (at: string | null, note: string | null) => void;
}) {
  const initial = detail.next_followup_at ? new Date(detail.next_followup_at) : null;
  const initialIso = initial
    ? new Date(initial.getTime() - initial.getTimezoneOffset() * 60_000).toISOString()
    : '';
  const [date, setDate] = useState(() => (initialIso ? initialIso.slice(0, 10) : istToday()));
  const [time, setTime] = useState(() => (initialIso ? initialIso.slice(11, 16) : '10:00'));
  const [note, setNote] = useState(detail.followup_note ?? '');
  const timestampValid = !date || !Number.isNaN(Date.parse(`${date}T${time || '10:00'}`));
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Follow-up"
      description="A reminder for you to call the customer again. Clear the date to remove it."
      size="md"
      submitLabel="Save"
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
        onSubmit(
          date ? new Date(`${date}T${time || '10:00'}`).toISOString() : null,
          note.trim() || null,
        );
      }}
    >
      <FormDialogSection title="When" columns={2}>
        <FormDialogField label="Date" optional>
          <DatePickerInput
            value={date}
            min={istToday()}
            aria-label="Follow-up date"
            onChange={setDate}
          />
        </FormDialogField>
        <FormDialogField label="Time" optional>
          <Input
            type="time"
            value={time}
            disabled={!date}
            aria-label="Follow-up time"
            onChange={(event) => setTime(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Why" optional className="sm:col-span-2">
          <Textarea
            value={note}
            maxLength={500}
            onChange={(event) => setNote(event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}
