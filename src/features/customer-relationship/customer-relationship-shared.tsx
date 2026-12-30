'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Badge } from '@/components/ui/badge';
import { toast } from '@/components/ui/toast';
import { cn } from '@/lib/utils';
import {
  callStatusLabels,
  callStatusVariant,
  callTypeLabels,
  callTypeVariant,
  careErrorText,
  caseStatusLabels,
  caseStatusVariant,
  casePriorityLabels,
  casePriorityVariant,
  departmentLabels,
  isCareConflict,
  type CareCallStatus,
  type CareCallType,
  type CareCaseStatus,
  type CareDepartment,
  type CareEvent,
} from './customer-relationship-api';

export {
  dateOnly,
  dateTime,
  InfoItem,
  SectionCard,
  todayIso,
} from '@/features/finance/finance-case-shared';
export { shortDate, whenLabel } from '@/features/exchange/exchange-shared';

/** Every query family a call or case change can move. */
export const careQueryFamilies = [
  'care-calls',
  'care-call',
  'care-cases',
  'care-case',
  'care-assignees',
  'care-dashboard',
  'care-feedback',
  'care-performance',
  'care-settings',
  'care-department',
  'care-overview',
  'customer-operational-cases',
  'notifications',
] as const;

export function useInvalidateCare() {
  const queryClient = useQueryClient();
  return () => {
    for (const key of careQueryFamilies) void queryClient.invalidateQueries({ queryKey: [key] });
  };
}

/** A call or case change: success toast, refresh of every view, the reason in words on failure. */
export function useCareAction<Input, Result>(
  run: (input: Input) => Promise<Result>,
  success: string | ((input: Input, result: Result) => string),
  onSuccess?: (result: Result, input: Input) => void,
) {
  const invalidate = useInvalidateCare();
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
      toast.add({ type: 'error', title: 'Not saved', description: careErrorText(error) });
      if (isCareConflict(error)) invalidate();
    },
  });
}

/** Says where a new complaint went: to the chosen department, or why it is still with the desk. */
export function complaintSavedText(
  saved: string,
  department: CareDepartment | null | undefined,
  sent: boolean | undefined,
) {
  if (!department) return `${saved}. The complaint is with you.`;
  return sent
    ? `${saved}. The complaint is with ${departmentLabels[department]}.`
    : `${saved}. ${departmentLabels[department]} has no manager in this branch, so the complaint is still with you.`;
}

const badge = 'rounded px-2 py-0 text-[11px]';

export function CallStatusBadge({ status }: { status: CareCallStatus }) {
  return (
    <Badge variant={callStatusVariant[status]} className={badge}>
      {callStatusLabels[status]}
    </Badge>
  );
}

export function CallTypeBadge({ type, className }: { type: CareCallType; className?: string }) {
  return (
    <Badge variant={callTypeVariant[type]} className={cn(badge, className)}>
      {callTypeLabels[type]}
    </Badge>
  );
}

export function CaseStatusBadge({ status, stage }: { status: CareCaseStatus; stage?: string }) {
  return (
    <Badge variant={caseStatusVariant[status]} className={badge}>
      {status === 'WITH_DEPARTMENT' && stage ? stage : caseStatusLabels[status]}
    </Badge>
  );
}

export function PriorityBadge({ priority }: { priority: string }) {
  if (priority !== 'URGENT' && priority !== 'HIGH') return null;
  return (
    <Badge variant={casePriorityVariant[priority]} className={badge}>
      {casePriorityLabels[priority]}
    </Badge>
  );
}

/** The 1–10 score, coloured: 9–10 green, 7–8 amber, up to 6 red. */
export function ScoreChip({ score, lowScore = 6 }: { score: number | null; lowScore?: number }) {
  if (score == null) return <span className="text-muted-foreground">—</span>;
  return (
    <span
      className={cn(
        'inline-flex min-w-9 justify-center rounded-md px-1.5 py-0.5 text-xs font-semibold tabular-nums',
        score <= lowScore
          ? 'bg-rose-50 text-rose-700'
          : score >= 9
            ? 'bg-emerald-50 text-emerald-700'
            : 'bg-amber-50 text-amber-700',
      )}
    >
      {score}/10
    </span>
  );
}

const eventLabels: Record<string, string> = {
  opened: 'Case opened',
  taken: 'Taken',
  released: 'Put back in the queue',
  assigned: 'Assigned',
  note: 'Note',
  rescheduled: 'Moved to another day',
  skipped: 'Skipped',
  reopened: 'Reopened',
  attempt: 'Called, not reached',
  unreachable: 'Could not reach',
  done: 'Call done',
  complaint_opened: 'Complaint opened',
  feedback_sent: 'Feedback link sent',
  followup_set: 'Follow-up set',
  followup_cleared: 'Follow-up cleared',
  priority: 'Priority changed',
  recalled: 'Called back from the department',
  sent_to_department: 'Sent to the department',
  department_reply: 'Department replied',
  department_done: 'Department acted',
  resolved: 'Resolved',
  closed: 'Closed',
  deadline_passed: 'Past the deadline',
  escalated: 'Escalated to the Sales Manager',
  escalation_answered: 'Sales Manager answered',
  demo_seed: 'Demo data',
};

export function careEventLabel(event: string) {
  return eventLabels[event] ?? event.replaceAll('_', ' ');
}

export function CareTimeline({ events, empty }: { events: CareEvent[]; empty?: string }) {
  if (events.length === 0)
    return (
      <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
        {empty ?? 'Nothing has happened yet.'}
      </p>
    );
  return (
    <ol className="space-y-3">
      {events.map((event) => (
        <li key={event.id} className="flex gap-3">
          <span className="mt-1.5 size-2 shrink-0 rounded-full bg-slate-300" />
          <div className="min-w-0 flex-1">
            <p className="text-sm text-heading">
              <span className="font-medium">{careEventLabel(event.event)}</span>
              {event.actor_name ? (
                <span className="text-muted-foreground"> · {event.actor_name}</span>
              ) : null}
            </p>
            {event.note ? (
              <p className="mt-0.5 whitespace-pre-line break-words text-xs text-slate-600">
                {event.note}
              </p>
            ) : null}
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              {new Date(event.created_at).toLocaleString('en-IN', {
                day: '2-digit',
                month: 'short',
                hour: '2-digit',
                minute: '2-digit',
              })}
            </p>
          </div>
        </li>
      ))}
    </ol>
  );
}

/** "in 3 h", "2 h late", "in 2 days" for a deadline. */
export function deadlineLabel(value: string | null | undefined) {
  if (!value) return '—';
  const minutes = Math.round((new Date(value).getTime() - Date.now()) / 60_000);
  const late = minutes < 0;
  const span = Math.abs(minutes);
  const text =
    span < 60
      ? `${span} min`
      : span < 48 * 60
        ? `${Math.round(span / 60)} h`
        : `${Math.round(span / 1440)} days`;
  return late ? `${text} late` : `in ${text}`;
}

export function isPast(value: string | null | undefined) {
  return Boolean(value) && new Date(value as string).getTime() < Date.now();
}
