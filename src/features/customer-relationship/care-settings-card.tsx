'use client';

import { useQuery } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { FormDialogField } from '@/components/shared/form-dialog';
import { ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import {
  callTypeLabels,
  callTypes,
  fetchCustomerRelationshipSettings,
  saveCustomerRelationshipSettings,
  type CareCallType,
  type CustomerRelationshipSettings,
} from './customer-relationship-api';
import { dateTime, useCareAction } from './customer-relationship-shared';

type NumberKey =
  | 'day1_after'
  | 'day7_after'
  | 'day30_after'
  | 'urgent_hours'
  | 'high_hours'
  | 'normal_hours'
  | 'low_hours'
  | 'low_score'
  | 'max_attempts'
  | 'first_service_days'
  | 'renewal_days_before';
type ToggleKey =
  | 'birthday_calls'
  | 'anniversary_calls'
  | 'delivery_anniversary_calls'
  | 'service_calls'
  | 'renewal_calls';

const numberFields: Array<{
  key: NumberKey;
  label: string;
  hint: string;
  min: number;
  max: number;
}> = [
  {
    key: 'day1_after',
    label: 'First call, days after delivery',
    hint: 'Usually 1',
    min: 0,
    max: 7,
  },
  {
    key: 'day7_after',
    label: 'Second call, days after delivery',
    hint: 'Usually 7',
    min: 2,
    max: 21,
  },
  {
    key: 'day30_after',
    label: 'Third call, days after delivery',
    hint: 'Usually 30',
    min: 10,
    max: 90,
  },
  { key: 'low_score', label: 'Complaint at score or below', hint: 'Out of 10', min: 1, max: 9 },
  {
    key: 'max_attempts',
    label: 'Tries before “could not reach”',
    hint: 'One try a day',
    min: 1,
    max: 10,
  },
  {
    key: 'urgent_hours',
    label: 'Urgent deadline (hours)',
    hint: 'Then to the Manager; twice it, Sales Manager',
    min: 1,
    max: 720,
  },
  { key: 'high_hours', label: 'High deadline (hours)', hint: '', min: 1, max: 720 },
  { key: 'normal_hours', label: 'Normal deadline (hours)', hint: '', min: 1, max: 720 },
  { key: 'low_hours', label: 'Low deadline (hours)', hint: '', min: 1, max: 720 },
  {
    key: 'first_service_days',
    label: 'First free service, days after delivery',
    hint: 'A reminder call',
    min: 15,
    max: 400,
  },
  {
    key: 'renewal_days_before',
    label: 'Insurance renewal call, days before expiry',
    hint: '',
    min: 1,
    max: 90,
  },
];
const toggleFields: Array<{ key: ToggleKey; label: string }> = [
  { key: 'birthday_calls', label: 'Birthday calls' },
  { key: 'anniversary_calls', label: 'Wedding anniversary calls' },
  { key: 'delivery_anniversary_calls', label: 'Car anniversary calls' },
  { key: 'service_calls', label: 'First free service calls' },
  { key: 'renewal_calls', label: 'Insurance renewal calls' },
];

type DraftQuestion = {
  id?: string;
  call_type: CareCallType;
  label: string;
  answer_type: 'YES_NO' | 'RATING' | 'TEXT';
  unhappy_answer: 'YES' | 'NO' | null;
  active: boolean;
  sort_order: number;
};

/**
 * The Customer Relationship Manager's settings: when the calls after delivery fall, the score that
 * opens a complaint, deadlines by priority, which life-of-car calls are made, and each call's
 * questions. Saved per dealership.
 */
export function CareSettingsCard() {
  const session = useWorkspaceSession();
  const query = useQuery({
    queryKey: ['care-settings', ...workspaceQueryScope(session)],
    queryFn: ({ signal }) => fetchCustomerRelationshipSettings(signal),
    retry: retryRpcRead,
  });
  if (query.isPending) return <Skeleton className="h-64 rounded-xl" />;
  if (query.isError || !query.data)
    return (
      <ErrorState
        title="Settings could not be loaded"
        reference="GDM-CARE-SETTINGS"
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );
  return <SettingsForm key={query.data.version} settings={query.data} />;
}

function SettingsForm({ settings }: { settings: CustomerRelationshipSettings }) {
  const [numbers, setNumbers] = useState<Record<NumberKey, string>>(
    () =>
      Object.fromEntries(
        numberFields.map((field) => [field.key, String(settings[field.key])]),
      ) as Record<NumberKey, string>,
  );
  const [toggles, setToggles] = useState<Record<ToggleKey, boolean>>(
    () =>
      Object.fromEntries(toggleFields.map((field) => [field.key, settings[field.key]])) as Record<
        ToggleKey,
        boolean
      >,
  );
  const [questions, setQuestions] = useState<DraftQuestion[]>(() =>
    settings.questions.map((question) => ({
      id: question.id,
      call_type: question.call_type,
      label: question.label,
      answer_type: question.answer_type,
      unhappy_answer:
        question.unhappy_answer === 'YES' || question.unhappy_answer === 'NO'
          ? question.unhappy_answer
          : null,
      active: question.active,
      sort_order: question.sort_order,
    })),
  );
  const [callType, setCallType] = useState<CareCallType>('DAY_1');
  const save = useCareAction(saveCustomerRelationshipSettings, 'Settings saved');
  const invalid = numberFields.find((field) => {
    const value = Number(numbers[field.key]);
    return !Number.isInteger(value) || value < field.min || value > field.max;
  });
  const shown = questions
    .map((question, index) => ({ question, index }))
    .filter(({ question }) => question.call_type === callType);
  const blankQuestion = questions.some((question) => question.label.trim().length < 3);
  const update = (index: number, patch: Partial<DraftQuestion>) =>
    setQuestions((current) =>
      current.map((item, at) => (at === index ? { ...item, ...patch } : item)),
    );

  return (
    <SectionCard
      title="Customer Relationship settings"
      description={
        settings.updated_by_name
          ? `Last changed by ${settings.updated_by_name}, ${dateTime(settings.updated_at)}`
          : 'Customer Relationship Manager only'
      }
      action={
        <Button
          size="sm"
          disabled={!settings.can_edit || Boolean(invalid) || blankQuestion || save.isPending}
          onClick={() =>
            save.mutate({
              version: settings.version,
              settings: {
                ...Object.fromEntries(
                  numberFields.map((field) => [field.key, Number(numbers[field.key])]),
                ),
                ...toggles,
              },
              questions: questions.map((question) => ({
                ...question,
                label: question.label.trim(),
              })),
            })
          }
        >
          Save settings
        </Button>
      }
    >
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {numberFields.map((field) => (
          <FormDialogField key={field.key} label={field.label} required>
            <Input
              inputMode="numeric"
              value={numbers[field.key]}
              onChange={(event) =>
                setNumbers((current) => ({ ...current, [field.key]: event.target.value }))
              }
            />
            <p className="mt-1 text-[11px] text-muted-foreground">
              {field.hint ? `${field.hint} · ` : ''}
              {field.min}–{field.max}
            </p>
          </FormDialogField>
        ))}
      </div>
      {invalid ? (
        <p className="mt-2 text-xs text-rose-700">
          {invalid.label} must be a whole number from {invalid.min} to {invalid.max}.
        </p>
      ) : null}

      <div className="mt-4 border-t border-slate-100 pt-3">
        <p className="mb-2 text-xs font-semibold text-heading">Calls through the car&apos;s life</p>
        <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-5">
          {toggleFields.map((field) => (
            <label
              key={field.key}
              className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 px-3 py-2 text-sm text-heading"
            >
              {field.label}
              <Switch
                aria-label={field.label}
                checked={toggles[field.key]}
                onCheckedChange={(checked) =>
                  setToggles((current) => ({ ...current, [field.key]: checked }))
                }
              />
            </label>
          ))}
        </div>
      </div>

      <div className="mt-4 border-t border-slate-100 pt-3">
        <p className="mb-1 text-xs font-semibold text-heading">Questions on each call</p>
        <p className="mb-2 text-[11px] text-muted-foreground">
          Yes/No questions open a complaint on the answer you mark as “not satisfied”; ratings open
          one at 2 out of 5 or below. Switched-off questions are kept for past calls.
        </p>
        <UnderlineTabs
          ariaLabel="Call type"
          value={callType}
          onValueChange={(value) => setCallType(value as CareCallType)}
          tabs={callTypes.map((type) => ({
            value: type,
            label: callTypeLabels[type],
            count: questions.filter((question) => question.call_type === type && question.active)
              .length,
          }))}
        />
        <ul className="mt-3 space-y-2">
          {shown.length === 0 ? (
            <li className="text-sm text-muted-foreground">
              No questions; the call only records remarks.
            </li>
          ) : null}
          {shown.map(({ question, index }) => (
            <li
              key={question.id ?? `new-${index}`}
              className="grid gap-2 sm:grid-cols-[1fr_9rem_9rem_auto] sm:items-center"
            >
              <Input
                value={question.label}
                maxLength={200}
                aria-label="Question"
                onChange={(event) => update(index, { label: event.target.value })}
              />
              <Select
                value={question.answer_type}
                onValueChange={(value) =>
                  update(index, {
                    answer_type: value as DraftQuestion['answer_type'],
                    unhappy_answer: value === 'YES_NO' ? (question.unhappy_answer ?? 'NO') : null,
                  })
                }
              >
                <SelectTrigger className="h-9 w-full [&>span]:truncate" aria-label="Answer">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="YES_NO">Yes / No</SelectItem>
                  <SelectItem value="RATING">1 to 5</SelectItem>
                  <SelectItem value="TEXT">Their words</SelectItem>
                </SelectContent>
              </Select>
              {question.answer_type === 'YES_NO' ? (
                <Select
                  value={question.unhappy_answer ?? 'NO'}
                  onValueChange={(value) =>
                    update(index, { unhappy_answer: value as 'YES' | 'NO' })
                  }
                >
                  <SelectTrigger
                    className="h-9 w-full [&>span]:truncate"
                    aria-label="Not satisfied when"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="NO">Unhappy on “No”</SelectItem>
                    <SelectItem value="YES">Unhappy on “Yes”</SelectItem>
                  </SelectContent>
                </Select>
              ) : (
                <span className="text-[11px] text-muted-foreground">
                  {question.answer_type === 'RATING' ? 'Unhappy at 2 or below' : 'Not scored'}
                </span>
              )}
              <Switch
                aria-label={`Use “${question.label}”`}
                checked={question.active}
                onCheckedChange={(checked) => update(index, { active: checked })}
              />
            </li>
          ))}
        </ul>
        <Button
          variant="outline"
          size="sm"
          className="mt-3"
          onClick={() =>
            setQuestions((current) => [
              ...current,
              {
                call_type: callType,
                label: '',
                answer_type: 'YES_NO',
                unhappy_answer: 'NO',
                active: true,
                sort_order:
                  (Math.max(0, ...shown.map(({ question }) => question.sort_order)) || 0) + 10,
              },
            ])
          }
        >
          <Plus className="size-3.5" />
          Add a question
        </Button>
      </div>
    </SectionCard>
  );
}
