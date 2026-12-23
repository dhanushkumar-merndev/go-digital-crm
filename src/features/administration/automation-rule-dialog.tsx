'use client';

import { useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { FlaskConical, Plus, Trash2 } from 'lucide-react';
import {
  FormDialog,
  FormDialogCheckbox,
  FormDialogField,
  FormDialogSection,
} from '@/components/shared/form-dialog';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { toast } from '@/components/ui/toast';
import { platformErrorText } from '@/features/platform/reason-dialog';
import { formatDateTime } from '@/lib/format';
import {
  automationActionNames,
  automationDueOptions,
  automationErrors,
  automationEvents,
  automationSources,
  automationStages,
  automationTemperatures,
  dueLabel,
  saveAutomation,
  testAutomation,
  workRoles,
  type AutomationAction,
  type AutomationActionType,
  type AutomationEvent,
  type AutomationOptions,
  type AutomationPayload,
  type AutomationRule,
} from './automation-workspace-api';

const allBranches = 'ALL';
const priorities = { LOW: 'Low', NORMAL: 'Normal', HIGH: 'High', URGENT: 'Urgent' } as const;

function blankAction(type: AutomationActionType = 'FOLLOWUP'): AutomationAction {
  return type === 'NOTIFY'
    ? { type, text: '', give_to: 'OWNER' }
    : { type, text: '', give_to: 'OWNER', due_minutes: 60, priority: 'NORMAL' };
}

function Choices({
  label,
  values,
  names,
  selected,
  onChange,
}: {
  label: string;
  values: readonly string[];
  names?: Record<string, string>;
  selected: string[];
  onChange: (next: string[]) => void;
}) {
  return (
    <fieldset className="col-span-full">
      <legend className="mb-2 text-xs font-medium text-heading">
        {label} <span className="font-normal text-muted-foreground">(none ticked = any)</span>
      </legend>
      <div className="flex flex-wrap gap-x-4 gap-y-2">
        {values.map((value) => (
          <label key={value} className="flex cursor-pointer items-center gap-1.5 text-xs">
            <Checkbox
              checked={selected.includes(value)}
              onCheckedChange={(checked) =>
                onChange(
                  checked === true
                    ? [...selected, value]
                    : selected.filter((item) => item !== value),
                )
              }
            />
            {names?.[value] ?? value}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function ActionFields({
  action,
  number,
  roles,
  onChange,
  onRemove,
}: {
  action: AutomationAction;
  number: number;
  roles: AutomationOptions['roles'];
  onChange: (next: AutomationAction) => void;
  onRemove?: () => void;
}) {
  const roleChoices =
    action.type === 'NOTIFY'
      ? roles
      : roles.filter((role) => workRoles[action.type as 'TASK' | 'FOLLOWUP'].includes(role.key));
  const giveTo =
    action.give_to === 'ROLE' ? `ROLE:${action.role_key ?? ''}` : (action.give_to as string);
  const giveToLabel =
    action.give_to === 'OWNER'
      ? 'Owner of the lead'
      : action.give_to === 'MANAGER'
        ? "Owner's team manager"
        : (roles.find((role) => role.key === action.role_key)?.name ?? 'Choose');
  return (
    <div className="col-span-full grid gap-3 rounded-lg border border-slate-200/80 bg-white p-3 sm:grid-cols-2">
      <div className="col-span-full flex items-center justify-between">
        <p className="text-xs font-semibold text-heading">Action {number}</p>
        {onRemove ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-label={`Remove action ${number}`}
            onClick={onRemove}
          >
            <Trash2 /> Remove
          </Button>
        ) : null}
      </div>
      <FormDialogField label="Do this" required>
        <Select
          value={action.type}
          onValueChange={(value) => {
            const next = blankAction(value as AutomationActionType);
            onChange({ ...next, text: action.text });
          }}
        >
          <SelectTrigger className="[&>span]:truncate" aria-label={`Action ${number}`}>
            <SelectValue>{automationActionNames[action.type]}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {Object.entries(automationActionNames).map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </FormDialogField>
      <FormDialogField
        label="Give it to"
        required
        hint={
          action.give_to === 'ROLE' && action.type !== 'NOTIFY'
            ? 'The person with the least open work gets it.'
            : undefined
        }
      >
        <Select
          value={giveTo}
          onValueChange={(value) => {
            const [kind, role] = String(value).split(':');
            onChange({
              ...action,
              give_to: kind as AutomationAction['give_to'],
              role_key: role || undefined,
            });
          }}
        >
          <SelectTrigger className="[&>span]:truncate" aria-label={`Who gets action ${number}`}>
            <SelectValue>{giveToLabel}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="OWNER">Owner of the lead</SelectItem>
            {action.type !== 'TASK' ? (
              <SelectItem value="MANAGER">Owner&apos;s team manager</SelectItem>
            ) : null}
            {roleChoices.map((role) => (
              <SelectItem key={role.key} value={`ROLE:${role.key}`}>
                {role.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </FormDialogField>
      <FormDialogField label="What it says" required className="col-span-full">
        <Input
          value={action.text}
          maxLength={160}
          placeholder={
            action.type === 'NOTIFY'
              ? 'New booking to prepare'
              : 'Call and ask about the test drive'
          }
          onChange={(event) => onChange({ ...action, text: event.target.value })}
        />
      </FormDialogField>
      {action.type !== 'NOTIFY' ? (
        <>
          <FormDialogField label="Due" required>
            <Select
              value={String(action.due_minutes)}
              onValueChange={(value) => onChange({ ...action, due_minutes: Number(value) })}
            >
              <SelectTrigger
                className="[&>span]:truncate"
                aria-label={`When action ${number} is due`}
              >
                <SelectValue>{dueLabel(action.due_minutes ?? 60)}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {automationDueOptions.map(([value, label]) => (
                  <SelectItem key={value} value={String(value)}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FormDialogField>
          <FormDialogField label="Priority" required>
            <Select
              value={action.priority ?? 'NORMAL'}
              onValueChange={(value) => onChange({ ...action, priority: String(value) })}
            >
              <SelectTrigger
                className="[&>span]:truncate"
                aria-label={`Priority of action ${number}`}
              >
                <SelectValue>
                  {priorities[(action.priority ?? 'NORMAL') as keyof typeof priorities]}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {Object.entries(priorities).map(([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FormDialogField>
        </>
      ) : null}
    </div>
  );
}

/** Mount it only while open: the form starts from `rule` once. */
export function AutomationRuleDialog({
  rule,
  options,
  onClose,
  onSaved,
}: {
  rule: AutomationRule | null;
  options: AutomationOptions;
  onClose: () => void;
  onSaved: () => void;
}) {
  const requestId = useRef(crypto.randomUUID());
  const ready = rule && !rule.needs_setup ? rule : null;
  const [name, setName] = useState(rule?.name ?? '');
  const [event, setEvent] = useState<AutomationEvent>(
    rule && rule.event_type in automationEvents
      ? (rule.event_type as AutomationEvent)
      : 'LEAD_CREATED',
  );
  const [branch, setBranch] = useState(
    rule?.branch_id ??
      (options.can_use_all_branches ? allBranches : (options.branches[0]?.id ?? '')),
  );
  const [conditions, setConditions] = useState(
    ready?.conditions ?? { sources: [], stages: [], temperatures: [] },
  );
  const [actions, setActions] = useState<AutomationAction[]>(ready?.actions ?? [blankAction()]);
  const [enabled, setEnabled] = useState(ready?.enabled ?? true);

  const payload: AutomationPayload = {
    name: name.trim(),
    event_type: event,
    branch_id: branch === allBranches ? null : branch,
    conditions,
    actions: actions.map((action) => ({ ...action, text: action.text.trim() })),
  };
  const valid =
    payload.name.length >= 2 &&
    Boolean(branch) &&
    payload.actions.every((action) => action.text.length >= 3);

  const test = useMutation({
    meta: { toast: false },
    mutationFn: () => testAutomation(payload),
  });
  const save = useMutation({
    meta: { toast: false },
    mutationFn: () =>
      saveAutomation({
        rule: rule ? { id: rule.id, version: rule.version } : null,
        payload,
        enabled,
        requestId: requestId.current,
      }),
    onSuccess: () => {
      toast.add({
        type: 'success',
        title: rule ? 'Rule saved' : 'Rule created',
        description: enabled
          ? 'It acts on what happens from now on, within a minute.'
          : 'It is switched off. Switch it on from the list when you are ready.',
      });
      onSaved();
      onClose();
    },
  });
  // A test result belongs to the choices it was made with.
  const change = <Value,>(set: (value: Value) => void) => {
    return (value: Value) => {
      test.reset();
      set(value);
    };
  };
  const failed = save.error ?? test.error;
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={rule ? (rule.needs_setup ? 'Set up this rule again' : 'Edit rule') : 'New rule'}
      description="When something happens in the CRM, the rule does the work once for that record. It never messages a customer."
      submitLabel={rule ? 'Save rule' : 'Create rule'}
      pending={save.isPending}
      submitDisabled={!valid}
      error={failed ? platformErrorText(failed, automationErrors) : undefined}
      onSubmit={(submitEvent) => {
        submitEvent.preventDefault();
        if (valid) save.mutate();
      }}
      footerExtra={
        <Button
          type="button"
          variant="outline"
          disabled={!valid || test.isPending}
          onClick={() => test.mutate()}
        >
          <FlaskConical /> {test.isPending ? 'Testing…' : 'Test'}
        </Button>
      }
    >
      {rule?.old_text ? (
        <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
          This rule was typed as text and never ran. It said: {rule.old_text}
        </p>
      ) : null}
      <FormDialogSection title="When">
        <FormDialogField label="Rule name" required>
          <Input
            value={name}
            maxLength={120}
            placeholder="Follow up after a test drive"
            onChange={(changed) => setName(changed.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Branch" required>
          <Select value={branch} onValueChange={(value) => change(setBranch)(String(value))}>
            <SelectTrigger className="[&>span]:truncate" aria-label="Branch">
              <SelectValue>
                {branch === allBranches
                  ? 'All branches'
                  : (options.branches.find((item) => item.id === branch)?.name ?? 'Choose')}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              {options.can_use_all_branches ? (
                <SelectItem value={allBranches}>All branches</SelectItem>
              ) : null}
              {options.branches.map((item) => (
                <SelectItem key={item.id} value={item.id}>
                  {item.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="When this happens" required className="col-span-full">
          <Select
            value={event}
            onValueChange={(value) => change(setEvent)(value as AutomationEvent)}
          >
            <SelectTrigger className="[&>span]:truncate" aria-label="When this happens">
              <SelectValue>{automationEvents[event]}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {Object.entries(automationEvents).map(([value, label]) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
      </FormDialogSection>
      <FormDialogSection title="Only if (optional)">
        <Choices
          label={event === 'LEAD_STAGE_CHANGED' ? 'The lead moves to' : 'The lead stage is'}
          values={automationStages}
          selected={conditions.stages}
          onChange={(stages) => change(setConditions)({ ...conditions, stages })}
        />
        <Choices
          label={event === 'LEAD_TEMPERATURE_CHANGED' ? 'The lead becomes' : 'The lead is'}
          values={Object.keys(automationTemperatures)}
          names={automationTemperatures}
          selected={conditions.temperatures}
          onChange={(temperatures) => change(setConditions)({ ...conditions, temperatures })}
        />
        <Choices
          label="The lead came from"
          values={automationSources}
          selected={conditions.sources}
          onChange={(sources) => change(setConditions)({ ...conditions, sources })}
        />
      </FormDialogSection>
      <FormDialogSection title="Then">
        {actions.map((action, index) => (
          <ActionFields
            key={index}
            number={index + 1}
            action={action}
            roles={options.roles}
            onChange={(next) =>
              change(setActions)(actions.map((item, at) => (at === index ? next : item)))
            }
            onRemove={
              actions.length > 1
                ? () => change(setActions)(actions.filter((_, at) => at !== index))
                : undefined
            }
          />
        ))}
        {actions.length < 5 ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="w-fit"
            onClick={() => change(setActions)([...actions, blankAction('NOTIFY')])}
          >
            <Plus /> Add another action
          </Button>
        ) : null}
        <FormDialogCheckbox
          checked={enabled}
          onCheckedChange={setEnabled}
          label="Switched on"
          description="It acts only on what happens after you save, at most 200 times an hour."
        />
      </FormDialogSection>
      {test.data ? (
        <FormDialogSection title="Test result" columns={1}>
          <p className="text-sm">
            {test.data.total
              ? `In the last 30 days this would have run ${test.data.capped ? 'at least ' : ''}${test.data.total.toLocaleString('en-IN')} ${test.data.total === 1 ? 'time' : 'times'}. Nothing was changed.`
              : 'Nothing in the last 30 days matches. Nothing was changed.'}
          </p>
          {test.data.samples.map((sample, index) => (
            <div key={index} className="rounded-lg border bg-white p-3 text-xs">
              <p className="font-medium text-heading">
                {sample.customer_name}
                <span className="font-normal text-muted-foreground">
                  {' '}
                  · {sample.branch_name} · {formatDateTime(sample.occurred_at)}
                </span>
              </p>
              {sample.actions.map((action, at) => (
                <p key={at} className="mt-1 text-muted-foreground">
                  {automationActionNames[action.type as AutomationActionType]}:{' '}
                  {action.people.length ? (
                    action.people.join(', ')
                  ) : (
                    <span className="text-rose-700">nobody could take it</span>
                  )}
                </p>
              ))}
            </div>
          ))}
        </FormDialogSection>
      ) : null}
    </FormDialog>
  );
}
