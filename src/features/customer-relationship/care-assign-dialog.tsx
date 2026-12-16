'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import {
  assignCareCalls,
  assignCareCases,
  careErrorText,
  fetchCareAssignees,
} from './customer-relationship-api';

/**
 * Customer Relationship Manager only: give calls or cases to a person of the desk in that branch.
 * `kind` decides which list the items come from.
 */
export function AssignCareDialog({
  kind,
  items,
  branchId,
  onClose,
  onDone,
}: {
  kind: 'call' | 'case';
  items: Array<{ id: string; number: string }>;
  branchId: string | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const session = useWorkspaceSession();
  const people = useQuery({
    queryKey: ['care-assignees', ...workspaceQueryScope(session), branchId ?? ''],
    queryFn: ({ signal }) => fetchCareAssignees(branchId, signal),
  });
  const [assignee, setAssignee] = useState('');
  const [note, setNote] = useState('');
  const noun = kind === 'call' ? 'call' : 'case';
  const assign = useMutation({
    meta: { toast: false },
    mutationFn: () =>
      kind === 'call'
        ? assignCareCalls({ callIds: items.map((item) => item.id), assignee, note })
        : assignCareCases({ caseIds: items.map((item) => item.id), assignee, note }),
    onSuccess: (result) => {
      toast.add({
        type: result.skipped > 0 ? 'warning' : 'success',
        title: `${result.assigned} ${result.assigned === 1 ? noun : `${noun}s`} assigned`,
        description:
          result.skipped > 0
            ? `${result.skipped} skipped: already finished, or the person does not work that branch.`
            : undefined,
      });
      onDone();
    },
  });
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={items.length === 1 ? `Assign ${items[0].number}` : `Assign ${items.length} ${noun}s`}
      description="The person is told in their notifications. Executives work only what is given to them or what they take."
      size="md"
      submitLabel="Assign"
      pendingLabel="Assigning…"
      pending={assign.isPending}
      submitDisabled={!assignee}
      error={assign.isError ? careErrorText(assign.error) : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        assign.mutate();
      }}
    >
      <FormDialogSection title="Who works it" columns={1}>
        <FormDialogField label="Customer Relationship person" required>
          <Select value={assignee} onValueChange={(value) => setAssignee(String(value))}>
            <SelectTrigger className="w-full [&>span]:truncate" aria-label="Person">
              <SelectValue placeholder={people.isPending ? 'Loading…' : 'Pick a person'} />
            </SelectTrigger>
            <SelectContent>
              {(people.data ?? []).map((person) => (
                <SelectItem key={person.id} value={person.id}>
                  {person.name} · {person.calls_due} calls due · {person.open_cases} open cases
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Note for them" optional>
          <Textarea
            value={note}
            maxLength={500}
            onChange={(event) => setNote(event.target.value)}
            placeholder={
              kind === 'call'
                ? 'e.g. Customer prefers calls after 6 pm; speak in Kannada'
                : 'e.g. Customer is upset about the RC delay; call before noon'
            }
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}
