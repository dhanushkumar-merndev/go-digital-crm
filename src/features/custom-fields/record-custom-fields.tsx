'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { SectionCard } from '@/components/shared/section-card';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { platformErrorText } from '@/features/platform/reason-dialog';
import { formatDate } from '@/lib/format';
import { createClient } from '@/lib/supabase/client';

const fieldSchema = z.object({
  definition_id: z.uuid(),
  label: z.string(),
  field_type: z.enum(['TEXT', 'NUMBER', 'DATE', 'BOOLEAN', 'SELECT', 'MULTI_SELECT']),
  options: z.array(z.string()),
  required: z.boolean(),
  help_text: z.string().nullable(),
  editable: z.boolean(),
  value: z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]).nullable(),
});
type Field = z.infer<typeof fieldSchema>;
type Value = Field['value'];
export type CustomFieldRecordType =
  | 'LEAD'
  | 'BOOKING'
  | 'FINANCE_CASE'
  | 'INSURANCE_CASE'
  | 'RTO_CASE'
  | 'EXCHANGE_CASE'
  | 'DELIVERY_CASE'
  | 'CARE_CASE'
  | 'ACCESSORY_JOB'
  | 'STOCK_UNIT';

const errors = {
  INVALID_CUSTOM_FIELD_VALUES: 'Fill in every field marked *, and check the values.',
  CUSTOM_FIELD_NOT_EDITABLE: 'One of these fields changed. Close this and try again.',
  PERMISSION_DENIED: 'You cannot change this record.',
};

function shown(field: Field) {
  const { value } = field;
  if (value === null || value === '') return '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (Array.isArray(value)) return value.join(', ');
  return field.field_type === 'DATE' ? formatDate(String(value)) : String(value);
}

function FieldInput({
  field,
  value,
  onChange,
}: {
  field: Field;
  value: Value;
  onChange: (value: Value) => void;
}) {
  const id = `custom-field-${field.definition_id}`;
  const empty = '\u0000none';
  let input;
  if (field.field_type === 'BOOLEAN' || field.field_type === 'SELECT') {
    const options =
      field.field_type === 'SELECT'
        ? field.options.map((option) => ({ value: option, label: option }))
        : [
            { value: 'true', label: 'Yes' },
            { value: 'false', label: 'No' },
          ];
    input = (
      <Select
        value={value === null ? empty : String(value)}
        onValueChange={(next) =>
          onChange(next === empty ? null : field.field_type === 'BOOLEAN' ? next === 'true' : next)
        }
      >
        <SelectTrigger id={id} className="[&>span]:truncate">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={empty}>Not filled in</SelectItem>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    );
  } else if (field.field_type === 'MULTI_SELECT') {
    const chosen = Array.isArray(value) ? value : [];
    input = (
      <div id={id} className="flex flex-wrap gap-x-4 gap-y-2 rounded-lg border p-3">
        {field.options.map((option) => (
          <label key={option} className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={chosen.includes(option)}
              onCheckedChange={(on) =>
                onChange(
                  on === true ? [...chosen, option] : chosen.filter((item) => item !== option),
                )
              }
            />
            {option}
          </label>
        ))}
      </div>
    );
  } else {
    const number = field.field_type === 'NUMBER';
    input = (
      <Input
        id={id}
        type={number ? 'number' : field.field_type === 'DATE' ? 'date' : 'text'}
        step={number ? 'any' : undefined}
        maxLength={1000}
        value={value === null ? '' : String(value)}
        onChange={(event) =>
          onChange(
            event.target.value === ''
              ? null
              : number
                ? Number(event.target.value)
                : event.target.value,
          )
        }
      />
    );
  }
  return (
    <div className="grid content-start gap-1.5">
      <Label htmlFor={id}>
        {field.label}
        {field.required ? <span className="text-destructive"> *</span> : null}
      </Label>
      {input}
      {field.help_text ? <p className="text-xs text-muted-foreground">{field.help_text}</p> : null}
    </div>
  );
}

/** The dealership's own fields on one record. Nothing shows when there are none. */
export function RecordCustomFields({
  type,
  recordId,
}: {
  type: CustomFieldRecordType;
  recordId: string;
}) {
  const client = useQueryClient();
  const session = useWorkspaceSession();
  const queryKey = ['record-custom-fields', ...workspaceQueryScope(session), type, recordId];
  const [draft, setDraft] = useState<Record<string, Value> | null>(null);
  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      const { data, error } = await createClient()
        .rpc('get_record_custom_fields', { target_type: type, target_id: recordId })
        .abortSignal(signal);
      if (error) throw error;
      return z.array(fieldSchema).parse(data);
    },
    staleTime: 60_000,
  });
  const fields = query.data ?? [];
  const editable = fields.filter((field) => field.editable);
  const save = useMutation({
    meta: { toast: false },
    mutationFn: async (values: Record<string, Value>) => {
      const { data, error } = await createClient().rpc('save_record_custom_fields', {
        target_type: type,
        target_id: recordId,
        target_values: values,
      });
      if (error) throw error;
      return z.array(fieldSchema).parse(data);
    },
    onSuccess: (next) => {
      client.setQueryData(queryKey, next);
      setDraft(null);
    },
  });
  if (query.isError)
    return (
      <p role="alert" className="text-sm text-destructive">
        Additional details could not be loaded.{' '}
        <button type="button" className="underline" onClick={() => void query.refetch()}>
          Retry
        </button>
      </p>
    );
  if (!fields.length) return null;
  const valueOf = (field: Field) =>
    draft && field.definition_id in draft ? draft[field.definition_id]! : field.value;
  const missing = editable.some((field) => {
    const value = valueOf(field);
    return (
      field.required && (value === null || value === '' || (Array.isArray(value) && !value.length))
    );
  });
  return (
    <SectionCard
      title="Additional details"
      className="h-auto"
      action={
        editable.length && !draft ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              save.reset();
              setDraft({});
            }}
          >
            Edit
          </Button>
        ) : undefined
      }
    >
      {draft ? (
        <form
          className="grid gap-4 sm:grid-cols-2"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate(
              Object.fromEntries(editable.map((field) => [field.definition_id, valueOf(field)])),
            );
          }}
        >
          {editable.map((field) => (
            <FieldInput
              key={field.definition_id}
              field={field}
              value={valueOf(field)}
              onChange={(value) => setDraft({ ...draft, [field.definition_id]: value })}
            />
          ))}
          {save.isError ? (
            <p role="alert" className="text-sm text-destructive sm:col-span-2">
              {platformErrorText(save.error, errors)}
            </p>
          ) : null}
          <div className="flex gap-2 sm:col-span-2">
            <Button type="submit" size="sm" disabled={missing || save.isPending}>
              {save.isPending ? 'Saving…' : 'Save'}
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={() => setDraft(null)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <dl className="grid gap-4 sm:grid-cols-2">
          {fields.map((field) => (
            <div key={field.definition_id} className="min-w-0">
              <dt className="text-xs text-muted-foreground">{field.label}</dt>
              <dd className="mt-1 whitespace-pre-wrap break-words text-sm">{shown(field)}</dd>
            </div>
          ))}
        </dl>
      )}
    </SectionCard>
  );
}
