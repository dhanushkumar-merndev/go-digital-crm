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
  assignInsuranceCases,
  fetchInsuranceAssignees,
  insuranceErrorText,
  type InsuranceCaseRow,
} from './insurance-api';

/** Insurance Manager only: give one or many cases to an Insurance person of their branch. */
export function AssignInsuranceCasesDialog({
  cases,
  branchId,
  onClose,
  onDone,
}: {
  cases: Array<Pick<InsuranceCaseRow, 'id' | 'case_number' | 'assigned_user_id'>>;
  branchId: string | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const session = useWorkspaceSession();
  const people = useQuery({
    queryKey: ['insurance-assignees', ...workspaceQueryScope(session), branchId ?? ''],
    queryFn: ({ signal }) => fetchInsuranceAssignees(branchId, signal),
  });
  const [assignee, setAssignee] = useState('');
  const [note, setNote] = useState('');
  const assign = useMutation({
    meta: { toast: false },
    mutationFn: () => assignInsuranceCases({ caseIds: cases.map((row) => row.id), assignee, note }),
    onSuccess: (result) => {
      toast.add({
        type: result.skipped > 0 ? 'warning' : 'success',
        title: `${result.assigned} ${result.assigned === 1 ? 'case' : 'cases'} assigned`,
        description:
          result.skipped > 0
            ? `${result.skipped} skipped: closed, or the person does not work that branch.`
            : undefined,
      });
      onDone();
    },
  });
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={cases.length === 1 ? `Assign ${cases[0].case_number}` : `Assign ${cases.length} cases`}
      description="The person is told in their notifications. Executives work only the cases given to them or that they take."
      size="md"
      submitLabel="Assign"
      pendingLabel="Assigning…"
      pending={assign.isPending}
      submitDisabled={!assignee}
      error={assign.isError ? insuranceErrorText(assign.error) : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        assign.mutate();
      }}
    >
      <FormDialogSection title="Who works it" columns={1}>
        <FormDialogField label="Insurance person" required>
          <Select value={assignee} onValueChange={(value) => setAssignee(String(value))}>
            <SelectTrigger className="w-full" aria-label="Insurance person">
              <SelectValue placeholder={people.isPending ? 'Loading…' : 'Pick a person'} />
            </SelectTrigger>
            <SelectContent>
              {(people.data ?? []).map((person) => (
                <SelectItem key={person.id} value={person.id}>
                  {person.name} · {person.open_cases} open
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
            placeholder="e.g. Customer wants zero-dep; delivery on Friday"
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}
