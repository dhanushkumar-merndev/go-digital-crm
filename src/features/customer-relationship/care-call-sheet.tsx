'use client';

import { useQuery } from '@tanstack/react-query';
import {
  CalendarClock,
  Copy,
  Hand,
  MessageSquareText,
  MoreHorizontal,
  Phone,
  RotateCcw,
  Send,
  UserRoundPlus,
} from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useState } from 'react';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { ErrorState } from '@/components/shared/page-states';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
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
import { toast } from '@/components/ui/toast';
import { customerDetailHref } from '@/lib/navigation/record-links';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  callOutcomeLabels,
  callOutcomes,
  caseCategories,
  departmentLabels,
  departments,
  feedbackChannelLabels,
  feedbackChannels,
  fetchCareCall,
  isAfterDeliveryCall,
  recordCareCall,
  sendCareFeedbackLink,
  updateCareCallWork,
  type CareAnswers,
  type CareCallDetail,
  type CareCallOutcome,
  type CareDepartment,
  type CareQuestion,
  type FeedbackChannel,
} from './customer-relationship-api';
import { AssignCareDialog } from './care-assign-dialog';
import {
  CallStatusBadge,
  CallTypeBadge,
  CareTimeline,
  InfoItem,
  ScoreChip,
  SectionCard,
  dateOnly,
  complaintSavedText,
  dateTime,
  useCareAction,
} from './customer-relationship-shared';

type SheetTab = 'call' | 'customer' | 'timeline';

export function CareCallSheet({ callId, onClose }: { callId: string | null; onClose: () => void }) {
  const detail = useQuery({
    queryKey: ['care-call', callId],
    queryFn: ({ signal }) => fetchCareCall(callId!, signal),
    enabled: Boolean(callId),
    retry: retryRpcRead,
  });
  return (
    <Sheet open={Boolean(callId)} onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" className="flex w-full flex-col gap-0 p-0 sm:max-w-3xl">
        {detail.data && detail.data.id === callId ? (
          <CallBody key={detail.data.id} detail={detail.data} onClose={onClose} />
        ) : detail.isError ? (
          <>
            <SheetHeader className="border-b border-slate-100 px-6 py-4 pr-12">
              <SheetTitle>Call</SheetTitle>
              <SheetDescription>Could not be opened</SheetDescription>
            </SheetHeader>
            <div className="px-6 py-5">
              <ErrorState
                title="This call could not be opened"
                description="It may be in a branch you no longer cover. Refresh the list."
                reference="GDM-CARE-CALL"
                onRetry={() => void detail.refetch()}
                retrying={detail.isFetching}
              />
            </div>
          </>
        ) : (
          <>
            <SheetHeader className="border-b border-slate-100 px-6 py-4 pr-12">
              <SheetTitle>Call</SheetTitle>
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

type Dialog = 'assign' | 'reschedule' | 'skip' | 'reopen' | 'note' | 'feedback' | null;

function CallBody({ detail, onClose }: { detail: CareCallDetail; onClose: () => void }) {
  const pathname = usePathname();
  const role = pathname.split('/')[1] ?? 'customer-care';
  const [tab, setTab] = useState<SheetTab>('call');
  const [dialog, setDialog] = useState<Dialog>(null);
  const { permissions } = detail;
  const due = detail.status === 'DUE';
  const finished = detail.status === 'UNREACHABLE' || detail.status === 'SKIPPED';
  const work = useCareAction(
    updateCareCallWork,
    (input) =>
      ({
        TAKE: 'The call is yours',
        RELEASE: 'Back in the queue',
        ASSIGN: 'Assigned',
        NOTE: 'Note added',
        RESCHEDULE: 'Moved to another day',
        SKIP: 'Call skipped',
        REOPEN: 'Call reopened',
      })[input.action],
    () => setDialog(null),
  );
  return (
    <>
      <SheetHeader className="border-b border-slate-100 px-6 py-4 pr-12">
        <div className="flex flex-wrap items-center gap-2">
          <SheetTitle>{detail.call_number}</SheetTitle>
          <CallTypeBadge type={detail.call_type} />
          <CallStatusBadge status={detail.status} />
          {detail.unhappy ? (
            <span className="rounded bg-rose-50 px-2 text-[11px] font-medium text-rose-700">
              Not satisfied
            </span>
          ) : null}
        </div>
        <SheetDescription>
          {detail.customer.name} · {detail.booking?.car ?? 'Car'} · {detail.branch_name} ·{' '}
          {detail.assigned_user_name ? `with ${detail.assigned_user_name}` : 'not taken yet'}
        </SheetDescription>
        <p
          className={cn(
            'mt-2 rounded-lg border px-3 py-2 text-xs',
            detail.attention
              ? 'border-rose-200 bg-rose-50/70 text-rose-900'
              : 'border-blue-200 bg-blue-50/70 text-blue-900',
          )}
        >
          <span className="font-medium">Due {dateOnly(detail.due_on)}:</span>{' '}
          {detail.reason ?? 'Call the customer'}
          {detail.attention ? ` · ${detail.attention}` : ''}
          {detail.attempts > 0 ? ` · ${detail.attempts} of ${detail.max_attempts} tries made` : ''}
        </p>
      </SheetHeader>

      <div className="border-b px-6">
        <UnderlineTabs
          ariaLabel="Call sections"
          value={tab}
          onValueChange={setTab}
          className="[&_[role=tablist]]:gap-1 [&_button]:px-2.5"
          tabs={[
            { value: 'call', label: due ? 'Call script' : 'Outcome' },
            { value: 'customer', label: 'Customer & car' },
            { value: 'timeline', label: 'Timeline', count: detail.events.length || undefined },
          ]}
        />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto bg-slate-50/40 px-6 py-5">
        {tab === 'call' ? (
          due && permissions.can_work ? (
            <RecordCallForm detail={detail} onFeedback={() => setDialog('feedback')} />
          ) : (
            <CallOutcome detail={detail} role={role} onFeedback={() => setDialog('feedback')} />
          )
        ) : null}
        {tab === 'customer' ? <CustomerAndCar detail={detail} role={role} /> : null}
        {tab === 'timeline' ? <CareTimeline events={detail.events} /> : null}
      </div>

      <SheetFooter className="flex-row flex-wrap items-center justify-end gap-2 border-t bg-slate-50/60 px-6 py-3.5">
        {!permissions.can_work && !permissions.can_take && due ? (
          <p className="mr-auto text-xs text-muted-foreground">
            {detail.assigned_user_name
              ? `${detail.assigned_user_name} has this call. You can read it.`
              : 'Read only.'}
          </p>
        ) : null}
        {permissions.can_take && due ? (
          <Button
            disabled={work.isPending}
            onClick={() =>
              work.mutate({ callId: detail.id, version: detail.version, action: 'TAKE' })
            }
          >
            <Hand className="size-4" />
            Take this call
          </Button>
        ) : null}
        {permissions.is_lead && due ? (
          <Button variant="outline" onClick={() => setDialog('assign')}>
            <UserRoundPlus className="size-4" />
            {detail.assigned_user_id ? 'Reassign' : 'Assign'}
          </Button>
        ) : null}
        {permissions.can_work && due ? (
          <Button variant="outline" onClick={() => setDialog('reschedule')}>
            <CalendarClock className="size-4" />
            Another day
          </Button>
        ) : null}
        {permissions.can_reopen && finished ? (
          <Button variant="outline" onClick={() => setDialog('reopen')}>
            <RotateCcw className="size-4" />
            Reopen
          </Button>
        ) : null}
        {permissions.can_work && due ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="icon" aria-label="More call actions">
                <MoreHorizontal className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => setDialog('note')}>Add note</DropdownMenuItem>
              {detail.assigned_user_id ? (
                <DropdownMenuItem
                  onClick={() =>
                    work.mutate({ callId: detail.id, version: detail.version, action: 'RELEASE' })
                  }
                >
                  Put back in the queue
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuSeparator />
              <DropdownMenuItem className="text-destructive" onClick={() => setDialog('skip')}>
                Skip this call…
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
      </SheetFooter>

      {dialog === 'assign' ? (
        <AssignCareDialog
          kind="call"
          items={[{ id: detail.id, number: detail.call_number }]}
          branchId={detail.branch_id}
          onClose={() => setDialog(null)}
          onDone={() => setDialog(null)}
        />
      ) : null}
      {dialog === 'reschedule' || dialog === 'reopen' ? (
        <DayDialog
          title={dialog === 'reschedule' ? 'Call on another day' : 'Reopen this call'}
          submitLabel={dialog === 'reschedule' ? 'Move' : 'Reopen'}
          pending={work.isPending}
          onClose={() => setDialog(null)}
          onSubmit={(day, note) =>
            work.mutate({
              callId: detail.id,
              version: detail.version,
              action: dialog === 'reschedule' ? 'RESCHEDULE' : 'REOPEN',
              dueOn: day,
              note,
            })
          }
        />
      ) : null}
      {dialog === 'skip' || dialog === 'note' ? (
        <TextDialog
          title={dialog === 'skip' ? 'Skip this call' : 'Add a note'}
          label={dialog === 'skip' ? 'Why it is skipped' : 'Note'}
          submitLabel={dialog === 'skip' ? 'Skip call' : 'Add note'}
          placeholder={
            dialog === 'skip'
              ? 'e.g. Customer moved abroad; spoke yesterday on another call'
              : 'e.g. Customer asked to call after 6 pm'
          }
          pending={work.isPending}
          onClose={() => setDialog(null)}
          onSubmit={(text) =>
            work.mutate({
              callId: detail.id,
              version: detail.version,
              action: dialog === 'skip' ? 'SKIP' : 'NOTE',
              note: text,
            })
          }
        />
      ) : null}
      {dialog === 'feedback' ? (
        <FeedbackLinkDialog detail={detail} onClose={() => setDialog(null)} />
      ) : null}
    </>
  );
}

// ------------------------------------------------------------------ the call itself
function RecordCallForm({
  detail,
  onFeedback,
}: {
  detail: CareCallDetail;
  onFeedback: () => void;
}) {
  const afterDelivery = isAfterDeliveryCall(detail.call_type);
  const [outcome, setOutcome] = useState<CareCallOutcome>('SPOKE');
  const [answers, setAnswers] = useState<CareAnswers>({});
  const [score, setScore] = useState<number | null>(null);
  const [remarks, setRemarks] = useState('');
  const [callbackOn, setCallbackOn] = useState('');
  const [raise, setRaise] = useState(false);
  const [department, setDepartment] = useState<CareDepartment | ''>('');
  const [category, setCategory] = useState('');
  const [complaint, setComplaint] = useState('');
  const record = useCareAction(recordCareCall, (input, result) =>
    input.outcome !== 'SPOKE'
      ? result.status === 'DUE'
        ? 'Saved. The call comes back on its next day.'
        : 'Call closed'
      : result.case_id
        ? complaintSavedText('Call saved', input.complaint?.department, result.department_sent)
        : 'Call saved',
  );
  const unanswered = detail.questions.filter(
    (question) => question.answer_type !== 'TEXT' && answers[question.code] === undefined,
  );
  const unhappyNow =
    (score !== null && score <= detail.low_score) ||
    detail.questions.some((question) => {
      const answer = answers[question.code];
      if (question.answer_type === 'YES_NO')
        return question.unhappy_answer !== null && answer === question.unhappy_answer;
      if (question.answer_type === 'RATING') return typeof answer === 'number' && answer <= 2;
      return false;
    });
  const spoke = outcome === 'SPOKE';
  const ready =
    !spoke ||
    ((!afterDelivery || (unanswered.length === 0 && score !== null)) &&
      (!raise || complaint.trim().length >= 5));

  const submit = () =>
    record.mutate({
      callId: detail.id,
      version: detail.version,
      outcome,
      answers: spoke ? answers : {},
      score: spoke ? score : null,
      remarks: remarks.trim() || null,
      callbackOn: !spoke && callbackOn ? callbackOn : null,
      complaint:
        spoke && (raise || unhappyNow)
          ? {
              department: department || null,
              category: category || undefined,
              description: complaint.trim() || undefined,
            }
          : null,
    });

  return (
    <div className="space-y-4">
      <SectionCard
        title="Call the customer"
        action={
          detail.customer.phone ? (
            <a
              href={`tel:${detail.customer.phone}`}
              className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
            >
              <Phone className="size-3.5" />
              {detail.customer.phone}
            </a>
          ) : null
        }
      >
        <p className="text-sm text-slate-700">{scriptOpening(detail)}</p>
        <label className="mt-3 grid max-w-sm gap-1.5 text-xs font-medium text-label">
          How did the call go?
          <Select value={outcome} onValueChange={(value) => setOutcome(value as CareCallOutcome)}>
            <SelectTrigger
              className="h-9 bg-white text-xs [&>span]:truncate"
              aria-label="Call outcome"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {callOutcomes.map((value) => (
                <SelectItem key={value} value={value}>
                  {callOutcomeLabels[value]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        {!spoke &&
        (outcome === 'NOT_REACHABLE' || outcome === 'SWITCHED_OFF' || outcome === 'CALL_BACK') ? (
          <div className="mt-3 grid max-w-sm gap-1.5 text-xs font-medium text-label">
            Call again on
            <DatePickerInput
              value={callbackOn}
              onChange={setCallbackOn}
              min={istToday()}
              placeholder="Tomorrow"
              aria-label="Call again on"
            />
            <span className="font-normal text-muted-foreground">
              {outcome === 'CALL_BACK'
                ? 'The call stays open until that day.'
                : `Try ${detail.attempts + 1} of ${detail.max_attempts}. After the last try the call is marked Could not reach.`}
            </span>
          </div>
        ) : null}
      </SectionCard>

      {spoke && detail.questions.length > 0 ? (
        <SectionCard
          title="Questions"
          action={
            afterDelivery && detail.questions.length > 0 ? (
              <span className="text-[11px] tabular-nums text-muted-foreground">
                {detail.questions.length - unanswered.length} / {detail.questions.length} answered
              </span>
            ) : null
          }
        >
          {afterDelivery && detail.questions.length > 0 ? (
            <Progress
              className="mb-3 h-1.5 bg-slate-100"
              value={Math.round(
                ((detail.questions.length - unanswered.length) / detail.questions.length) * 100,
              )}
            />
          ) : null}
          <ol className="space-y-3">
            {detail.questions.map((question, index) => (
              <QuestionRow
                key={question.code}
                index={index + 1}
                question={question}
                value={answers[question.code]}
                onChange={(value) =>
                  setAnswers((current) => {
                    const next = { ...current };
                    if (value === undefined) delete next[question.code];
                    else next[question.code] = value;
                    return next;
                  })
                }
              />
            ))}
          </ol>
        </SectionCard>
      ) : null}

      {spoke && afterDelivery ? (
        <SectionCard title="Overall score">
          <p className="mb-2 text-xs text-muted-foreground">
            “On a scale of 1 to 10, how likely are you to recommend us to a friend?” A score of{' '}
            {detail.low_score} or less opens a complaint.
          </p>
          <div className="flex flex-wrap gap-1.5">
            {Array.from({ length: 10 }, (_, index) => index + 1).map((value) => (
              <button
                key={value}
                type="button"
                onClick={() => setScore(value)}
                aria-pressed={score === value}
                className={cn(
                  'size-9 rounded-md border text-sm font-medium tabular-nums transition-colors',
                  score === value
                    ? value <= detail.low_score
                      ? 'border-rose-500 bg-rose-500 text-white'
                      : value >= 9
                        ? 'border-emerald-600 bg-emerald-600 text-white'
                        : 'border-amber-500 bg-amber-500 text-white'
                    : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50',
                )}
              >
                {value}
              </button>
            ))}
          </div>
        </SectionCard>
      ) : null}

      {spoke ? (
        <SectionCard title={unhappyNow ? 'Complaint (opens on save)' : 'Anything to look into?'}>
          {unhappyNow ? (
            <p className="mb-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-800">
              The customer is not satisfied, so a complaint opens when you save. It is yours to
              follow up. Choose the department that must act and it goes to their manager when you
              save.
            </p>
          ) : (
            <label className="mb-3 flex items-center gap-2 text-sm text-heading">
              <Checkbox checked={raise} onCheckedChange={(checked) => setRaise(Boolean(checked))} />
              The customer raised something: open a complaint
            </label>
          )}
          {unhappyNow || raise ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="grid gap-1.5 text-xs font-medium text-label">
                Department to act
                <Select
                  value={department || 'none'}
                  onValueChange={(value) =>
                    setDepartment(value === 'none' ? '' : (value as CareDepartment))
                  }
                >
                  <SelectTrigger
                    className="h-9 bg-white text-xs [&>span]:truncate"
                    aria-label="Department"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">Decide later</SelectItem>
                    {departments.map((value) => (
                      <SelectItem key={value} value={value}>
                        {departmentLabels[value]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </label>
              <label className="grid gap-1.5 text-xs font-medium text-label">
                What it is about
                <Select
                  value={category || 'none'}
                  onValueChange={(value) => setCategory(value === 'none' ? '' : value)}
                >
                  <SelectTrigger
                    className="h-9 bg-white text-xs [&>span]:truncate"
                    aria-label="Category"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">Not sure</SelectItem>
                    {caseCategories.map((value) => (
                      <SelectItem key={value} value={value}>
                        {value}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </label>
              <label className="grid gap-1.5 text-xs font-medium text-label sm:col-span-2">
                What the customer said
                <Textarea
                  value={complaint}
                  maxLength={2000}
                  onChange={(event) => setComplaint(event.target.value)}
                  placeholder="e.g. RC not received yet; the Delivery team promised it within a week"
                />
              </label>
            </div>
          ) : null}
        </SectionCard>
      ) : null}

      <SectionCard title="Remarks">
        <Textarea
          value={remarks}
          maxLength={2000}
          onChange={(event) => setRemarks(event.target.value)}
          placeholder="Anything worth remembering for the next call"
        />
        <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
          {afterDelivery && detail.booking && detail.feedback?.status !== 'COMPLETED' ? (
            <Button variant="outline" onClick={onFeedback}>
              <Send className="size-4" />
              {detail.feedback?.sent_at ? 'Send the feedback link again' : 'Send feedback link'}
            </Button>
          ) : null}
          <Button disabled={!ready || record.isPending} onClick={submit}>
            {record.isPending ? 'Saving…' : 'Save call'}
          </Button>
        </div>
        {spoke && afterDelivery && !ready ? (
          <p className="mt-2 text-right text-[11px] text-muted-foreground">
            Answer every question and give the score to save.
          </p>
        ) : null}
      </SectionCard>
    </div>
  );
}

function scriptOpening(detail: CareCallDetail) {
  const name = detail.customer.name.split(' ')[0];
  const car = detail.booking?.car?.split(' · ')[0] ?? 'your new car';
  switch (detail.call_type) {
    case 'DAY_1':
      return `Namaste ${name}, this is the Customer Relationship team. Thank you for taking delivery of ${car} yesterday. Do you have two minutes for a few questions?`;
    case 'DAY_7':
      return `Namaste ${name}, it has been a week with ${car}. How is the car, and did everything we promised reach you?`;
    case 'DAY_30':
      return `Namaste ${name}, it has been a month with ${car}. A few quick questions about your experience with us.`;
    case 'BIRTHDAY':
      return `Wish ${name} a very happy birthday on behalf of the dealership. Ask how the car is doing.`;
    case 'WEDDING_ANNIVERSARY':
      return `Wish ${name} a happy wedding anniversary on behalf of the dealership.`;
    case 'DELIVERY_ANNIVERSARY':
      return `Wish ${name} on completing another year with ${car}. Remind them about the periodic service.`;
    case 'FIRST_SERVICE':
      return `Remind ${name} that the first free service of ${car} is due soon and help them book a slot.`;
    case 'INSURANCE_RENEWAL':
      return `Remind ${name} that the insurance of ${car} is due for renewal and ask if they would like a quote.`;
  }
}

function QuestionRow({
  index,
  question,
  value,
  onChange,
}: {
  index: number;
  question: CareQuestion;
  value: string | number | undefined;
  onChange: (value: string | number | undefined) => void;
}) {
  return (
    <li className="rounded-lg border border-slate-200 bg-white px-3 py-2.5">
      <p className="text-sm text-heading">
        <span className="mr-1 text-xs tabular-nums text-muted-foreground">{index}.</span>
        {question.label}
      </p>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {question.answer_type === 'YES_NO'
          ? (['YES', 'NO'] as const).map((option) => (
              <button
                key={option}
                type="button"
                aria-pressed={value === option}
                onClick={() => onChange(value === option ? undefined : option)}
                className={cn(
                  'h-8 rounded-md border px-3 text-xs font-medium transition-colors',
                  value === option
                    ? question.unhappy_answer === option
                      ? 'border-rose-500 bg-rose-500 text-white'
                      : 'border-emerald-600 bg-emerald-600 text-white'
                    : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50',
                )}
              >
                {option === 'YES' ? 'Yes' : 'No'}
              </button>
            ))
          : null}
        {question.answer_type === 'RATING'
          ? [1, 2, 3, 4, 5].map((option) => (
              <button
                key={option}
                type="button"
                aria-pressed={value === option}
                onClick={() => onChange(value === option ? undefined : option)}
                className={cn(
                  'size-8 rounded-md border text-xs font-medium tabular-nums transition-colors',
                  value === option
                    ? option <= 2
                      ? 'border-rose-500 bg-rose-500 text-white'
                      : 'border-primary bg-primary text-primary-foreground'
                    : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50',
                )}
              >
                {option}
              </button>
            ))
          : null}
        {question.answer_type === 'TEXT' ? (
          <Input
            className="h-8 bg-white text-xs"
            maxLength={500}
            value={typeof value === 'string' ? value : ''}
            onChange={(event) => onChange(event.target.value || undefined)}
            placeholder="Their words (optional)"
          />
        ) : null}
      </div>
    </li>
  );
}

function CallOutcome({
  detail,
  role,
  onFeedback,
}: {
  detail: CareCallDetail;
  role: string;
  onFeedback: () => void;
}) {
  const answers = detail.answers ?? {};
  return (
    <div className="space-y-4">
      <SectionCard
        title="Outcome"
        action={
          isAfterDeliveryCall(detail.call_type) ? (
            <ScoreChip score={detail.score} lowScore={detail.low_score} />
          ) : null
        }
      >
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <InfoItem label="Status">
            <CallStatusBadge status={detail.status} />
          </InfoItem>
          <InfoItem label="Last try">
            {detail.last_outcome
              ? (callOutcomeLabels[detail.last_outcome as CareCallOutcome] ?? detail.last_outcome)
              : '—'}
          </InfoItem>
          <InfoItem label="Tries">{`${detail.attempts} of ${detail.max_attempts}`}</InfoItem>
          <InfoItem label="Finished">{detail.done_at ? dateTime(detail.done_at) : '—'}</InfoItem>
          <InfoItem label="By">{detail.done_by_name ?? '—'}</InfoItem>
          {detail.case ? (
            <InfoItem label="Complaint">
              <Link
                href={`/${role}/customer-cases?view=ALL&case=${detail.case.id}`}
                className="text-primary hover:underline"
              >
                {detail.case.case_number}
              </Link>{' '}
              · {detail.case.stage}
            </InfoItem>
          ) : null}
        </div>
        {detail.remarks || detail.skip_reason ? (
          <p className="mt-3 whitespace-pre-line rounded-md bg-slate-50 px-3 py-2 text-xs text-slate-700">
            {detail.skip_reason ?? detail.remarks}
          </p>
        ) : null}
      </SectionCard>
      {detail.questions.length > 0 && Object.keys(answers).length > 0 ? (
        <SectionCard title="Answers">
          <ol className="space-y-2">
            {detail.questions.map((question) => {
              const answer = answers[question.code];
              const unhappy =
                (question.answer_type === 'YES_NO' && answer === question.unhappy_answer) ||
                (question.answer_type === 'RATING' && typeof answer === 'number' && answer <= 2);
              return (
                <li key={question.code} className="flex items-start justify-between gap-4 text-sm">
                  <span className="text-slate-700">{question.label}</span>
                  <span
                    className={cn(
                      'shrink-0 font-medium',
                      unhappy ? 'text-rose-700' : 'text-heading',
                    )}
                  >
                    {answer === undefined
                      ? '—'
                      : answer === 'YES'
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
        </SectionCard>
      ) : null}
      {isAfterDeliveryCall(detail.call_type) ? (
        <FeedbackCard
          detail={detail}
          onFeedback={detail.permissions.can_work ? onFeedback : undefined}
        />
      ) : null}
    </div>
  );
}

function FeedbackCard({ detail, onFeedback }: { detail: CareCallDetail; onFeedback?: () => void }) {
  const feedback = detail.feedback;
  return (
    <SectionCard
      title="Feedback form"
      action={
        onFeedback && detail.booking && feedback?.status !== 'COMPLETED' ? (
          <Button variant="outline" size="sm" onClick={onFeedback}>
            <Send className="size-3.5" />
            {feedback?.sent_at ? 'Send again' : 'Send link'}
          </Button>
        ) : null
      }
    >
      {feedback ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <InfoItem label="Sent">
            {feedback.sent_at ? dateTime(feedback.sent_at) : 'Not yet'}
          </InfoItem>
          <InfoItem label="Filled">
            {feedback.submitted_at ? dateTime(feedback.submitted_at) : 'Not yet'}
          </InfoItem>
          <InfoItem label="Rating">{feedback.rating ? `${feedback.rating} ★` : '—'}</InfoItem>
          <InfoItem label="Google review">
            {feedback.sent_to_google_at ? `Opened ${dateOnly(feedback.sent_to_google_at)}` : '—'}
          </InfoItem>
          {feedback.comments ? (
            <InfoItem label="Comments" className="col-span-2 sm:col-span-3">
              {feedback.comments}
            </InfoItem>
          ) : null}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          The feedback link has not gone to this customer yet.
        </p>
      )}
    </SectionCard>
  );
}

function CustomerAndCar({ detail, role }: { detail: CareCallDetail; role: string }) {
  const { customer, booking, renewal } = detail;
  return (
    <div className="space-y-4">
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
          <InfoItem label="WhatsApp">{customer.whatsapp_phone ?? customer.phone ?? '—'}</InfoItem>
          <InfoItem label="Email">{customer.email ?? '—'}</InfoItem>
        </div>
      </SectionCard>
      {booking ? (
        <SectionCard title="Car">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <InfoItem label="Car">{booking.car ?? '—'}</InfoItem>
            <InfoItem label="Booking">{booking.booking_number ?? '—'}</InfoItem>
            <InfoItem label="Sales Consultant">{booking.consultant_name ?? '—'}</InfoItem>
            <InfoItem label="Delivered">
              {booking.delivered_at ? dateOnly(booking.delivered_at) : '—'}
            </InfoItem>
            <InfoItem label="Delivered by">{booking.delivered_by_name ?? '—'}</InfoItem>
          </div>
        </SectionCard>
      ) : null}
      {renewal ? (
        <SectionCard title="Insurance renewal">
          <div className="grid grid-cols-2 gap-3">
            <InfoItem label="Policy ends">{dateOnly(renewal.due_date)}</InfoItem>
            <InfoItem label="Renewal status">{renewal.status.toLowerCase()}</InfoItem>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            The Insurance desk renews the policy. Tell them if the customer wants a quote.
          </p>
        </SectionCard>
      ) : null}
      {detail.open_cases.length > 0 ? (
        <SectionCard title="Open complaints and queries">
          <ul className="space-y-2">
            {detail.open_cases.map((item) => (
              <li key={item.id} className="flex items-center justify-between gap-3 text-sm">
                <Link
                  href={`/${role}/customer-cases?view=ALL&case=${item.id}`}
                  className="min-w-0 truncate text-primary hover:underline"
                >
                  {item.case_number} · {item.subject}
                </Link>
                <span className="shrink-0 text-xs text-muted-foreground">{item.stage}</span>
              </li>
            ))}
          </ul>
        </SectionCard>
      ) : null}
      {detail.other_calls.length > 0 ? (
        <SectionCard title="Other calls to this customer">
          <ul className="space-y-1.5">
            {detail.other_calls.map((item) => (
              <li key={item.id} className="flex items-center justify-between gap-3 text-sm">
                <span className="min-w-0 truncate text-heading">
                  {item.call_type_label} · {dateOnly(item.due_on)}
                </span>
                <span className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                  {item.status.toLowerCase()}
                  {item.score != null ? (
                    <ScoreChip score={item.score} lowScore={detail.low_score} />
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        </SectionCard>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------ dialogs
function FeedbackLinkDialog({ detail, onClose }: { detail: CareCallDetail; onClose: () => void }) {
  const [channel, setChannel] = useState<FeedbackChannel>('WHATSAPP');
  const [link, setLink] = useState<string | null>(null);
  const send = useCareAction(sendCareFeedbackLink, 'Feedback link ready', (result) =>
    setLink(`${window.location.origin}/feedback/${result.token}`),
  );
  const copy = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      toast.add({ type: 'success', title: 'Link copied' });
    } catch {
      toast.add({ type: 'error', title: 'Copy the link by hand' });
    }
  };
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Feedback link"
      description="A personal link to the feedback form for this car, valid for 30 days. A new link replaces the old one."
      size="md"
      submitLabel={link ? 'Done' : 'Make the link'}
      pending={send.isPending}
      onSubmit={(event) => {
        event.preventDefault();
        if (link) onClose();
        else send.mutate({ callId: detail.id, version: detail.version, channel });
      }}
    >
      <FormDialogSection title="How you share it" columns={1}>
        <FormDialogField label="Shared on" required>
          <Select
            value={channel}
            onValueChange={(value) => setChannel(value as FeedbackChannel)}
            disabled={Boolean(link)}
          >
            <SelectTrigger className="w-full [&>span]:truncate" aria-label="Shared on">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {feedbackChannels.map((value) => (
                <SelectItem key={value} value={value}>
                  {feedbackChannelLabels[value]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        {link ? (
          <FormDialogField label="Link">
            <div className="flex gap-2">
              <Input
                readOnly
                value={link}
                className="text-xs"
                onFocus={(event) => event.target.select()}
              />
              <Button type="button" variant="outline" onClick={() => void copy()}>
                <Copy className="size-4" />
                Copy
              </Button>
            </div>
            <p className="mt-1.5 flex items-center gap-1 text-[11px] text-muted-foreground">
              <MessageSquareText className="size-3" />
              Paste it to {detail.customer.name} on {feedbackChannelLabels[channel]}. The CRM
              records that you shared it; it does not send it for you.
            </p>
          </FormDialogField>
        ) : null}
      </FormDialogSection>
    </FormDialog>
  );
}

function DayDialog({
  title,
  submitLabel,
  pending,
  onClose,
  onSubmit,
}: {
  title: string;
  submitLabel: string;
  pending: boolean;
  onClose: () => void;
  onSubmit: (day: string, note: string | null) => void;
}) {
  const [day, setDay] = useState('');
  const [note, setNote] = useState('');
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={title}
      size="md"
      submitLabel={submitLabel}
      pending={pending}
      submitDisabled={!day}
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit(day, note.trim() || null);
      }}
    >
      <FormDialogSection title="When" columns={1}>
        <FormDialogField label="Call on" required>
          <DatePickerInput value={day} onChange={setDay} min={istToday()} aria-label="Call on" />
        </FormDialogField>
        <FormDialogField label="Why" optional>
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

export function TextDialog({
  title,
  label,
  submitLabel,
  placeholder,
  minLength = 2,
  pending,
  onClose,
  onSubmit,
}: {
  title: string;
  label: string;
  submitLabel: string;
  placeholder?: string;
  minLength?: number;
  pending: boolean;
  onClose: () => void;
  onSubmit: (text: string) => void;
}) {
  const [text, setText] = useState('');
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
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
            placeholder={placeholder}
            onChange={(event) => setText(event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}
