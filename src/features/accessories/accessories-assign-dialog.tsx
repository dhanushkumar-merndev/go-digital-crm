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
  accessoriesErrorText,
  assignAccessoryJobs,
  fetchAccessoryAssignees,
  type JobRow,
} from './accessories-api';

/** Accessories Manager only: give one or many fitting jobs to someone on the desk of their branch. */
export function AssignAccessoryJobsDialog({
  jobs,
  branchId,
  onClose,
  onDone,
}: {
  jobs: Array<Pick<JobRow, 'id' | 'job_number'>>;
  branchId: string | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const session = useWorkspaceSession();
  const people = useQuery({
    queryKey: ['accessories', 'assignees', ...workspaceQueryScope(session), branchId ?? ''],
    queryFn: ({ signal }) => fetchAccessoryAssignees(branchId, signal),
  });
  const [assignee, setAssignee] = useState('');
  const [note, setNote] = useState('');
  const assign = useMutation({
    meta: { toast: false },
    mutationFn: () => assignAccessoryJobs({ jobIds: jobs.map((job) => job.id), assignee, note }),
    onSuccess: (result) => {
      toast.add({
        type: result.skipped > 0 ? 'warning' : 'success',
        title: `${result.assigned} ${result.assigned === 1 ? 'job' : 'jobs'} assigned`,
        description:
          result.skipped > 0
            ? `${result.skipped} skipped: done, cancelled, or the person does not work that branch.`
            : undefined,
      });
      onDone();
    },
  });
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={jobs.length === 1 ? `Assign ${jobs[0].job_number}` : `Assign ${jobs.length} jobs`}
      description="The person is told in their notifications. Executives work only the jobs given to them or that they take."
      size="md"
      submitLabel="Assign"
      pendingLabel="Assigning…"
      pending={assign.isPending}
      submitDisabled={!assignee}
      error={assign.isError ? accessoriesErrorText(assign.error) : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        assign.mutate();
      }}
    >
      <FormDialogSection title="Who fits it" columns={1}>
        <FormDialogField label="Accessories person" required>
          <Select value={assignee} onValueChange={(value) => setAssignee(String(value))}>
            <SelectTrigger className="w-full [&>span]:truncate" aria-label="Accessories person">
              <SelectValue placeholder={people.isPending ? 'Loading…' : 'Pick a person'} />
            </SelectTrigger>
            <SelectContent>
              {(people.data ?? []).map((person) => (
                <SelectItem key={person.id} value={person.id}>
                  {person.name} · {person.open_jobs} open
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
            placeholder="e.g. Delivery is Saturday morning; fit the seat covers first"
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}
