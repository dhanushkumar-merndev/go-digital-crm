'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Pause, Play, Trash2, Workflow } from 'lucide-react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { PageShell } from '@/components/shared/page-header';
import { SectionCard } from '@/components/shared/section-card';
import { StatusBadge } from '@/components/shared/status-badge';
import { TablePagination, type TablePageSize } from '@/components/shared/table-pagination';
import { AutomationRuleDetailSkeleton } from '@/components/skeletons';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { toast } from '@/components/ui/toast';
import { platformErrorText } from '@/features/platform/reason-dialog';
import { formatDateTime } from '@/lib/format';
import {
  actionText,
  automationActionNames,
  automationErrors,
  automationEvents,
  automationKey,
  automationProblem,
  conditionText,
  fetchAutomation,
  setAutomationState,
  type AutomationActionType,
  type AutomationEvent,
} from './automation-workspace-api';

export function AutomationRuleDetailWorkspace({ ruleId, role }: { ruleId: string; role: string }) {
  const session = useWorkspaceSession();
  const client = useQueryClient();
  const router = useRouter();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<TablePageSize>(25);
  const [deleting, setDeleting] = useState(false);
  const backHref = `/${role}/automation-rules`;
  const detail = useQuery({
    queryKey: [...automationKey, ...workspaceQueryScope(session), 'rule', ruleId, page, pageSize],
    queryFn: ({ signal }) => fetchAutomation(ruleId, page, pageSize, signal),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
  const change = useMutation({
    meta: { toast: false },
    mutationFn: setAutomationState,
    onSuccess: (_, { state }) => {
      toast.add({
        type: 'success',
        title: { ON: 'Rule switched on', OFF: 'Rule switched off', DELETED: 'Rule deleted' }[state],
      });
      if (state === 'DELETED') router.push(backHref);
      else void client.invalidateQueries({ queryKey: automationKey });
    },
    onError: (error) =>
      toast.add({
        type: 'error',
        title: 'Rule not changed',
        description: platformErrorText(error, automationErrors),
      }),
  });
  if (detail.isPending) return <AutomationRuleDetailSkeleton />;
  if (detail.isError)
    return (
      <PageShell>
        <ErrorState
          title="This rule could not be opened"
          description="It may have been deleted, or belong to a branch you do not manage."
          onRetry={() => void detail.refetch()}
          retrying={detail.isFetching}
        />
      </PageShell>
    );
  const { rule, runs, total } = detail.data;
  return (
    <PageShell>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-bold tracking-tight text-heading">{rule.name}</h1>
            <StatusBadge
              value={rule.needs_setup ? 'Set up again' : rule.enabled ? 'Active' : 'Inactive'}
            />
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {rule.branch_name ?? 'All branches'} · Last changed {formatDateTime(rule.updated_at)}
            {rule.updated_by_name ? ` by ${rule.updated_by_name}` : ''}
          </p>
        </div>
        <div className="flex gap-2">
          <Button asChild variant="outline">
            <Link href={backHref}>
              <ArrowLeft /> All rules
            </Link>
          </Button>
          {rule.can_edit ? (
            <>
              <Button variant="outline" onClick={() => setDeleting(true)}>
                <Trash2 /> Delete
              </Button>
              {rule.needs_setup ? null : (
                <Button
                  disabled={change.isPending}
                  onClick={() =>
                    change.mutate({
                      id: rule.id,
                      version: rule.version,
                      state: rule.enabled ? 'OFF' : 'ON',
                    })
                  }
                >
                  {rule.enabled ? <Pause /> : <Play />}
                  {rule.enabled ? 'Switch off' : 'Switch on'}
                </Button>
              )}
            </>
          ) : null}
        </div>
      </div>
      {rule.needs_setup ? (
        <SectionCard title="Set this rule up again" className="h-auto">
          <p className="text-sm text-muted-foreground">
            It was typed as text and never ran: {rule.old_text}. Open it from the list with Set up.
          </p>
        </SectionCard>
      ) : (
        <div className="grid gap-4 lg:grid-cols-3">
          <SectionCard title="When">
            <p className="text-sm">{automationEvents[rule.event_type as AutomationEvent]}</p>
          </SectionCard>
          <SectionCard title="Only if">
            <p className="text-sm">{conditionText(rule)}</p>
          </SectionCard>
          <SectionCard title="Then">
            {rule.actions.map((action, index) => (
              <div key={index} className="text-sm [&+div]:mt-2">
                <p>{actionText(action)}</p>
                <p className="text-xs text-muted-foreground">“{action.text}”</p>
              </div>
            ))}
          </SectionCard>
        </div>
      )}
      <SectionCard
        flush
        className="h-auto"
        title="What it did"
        description={`Last 30 days: ${rule.runs_30d.toLocaleString('en-IN')} done, ${rule.failed_30d.toLocaleString('en-IN')} failed, ${rule.skipped_30d.toLocaleString('en-IN')} skipped at the limit of 200 an hour.`}
      >
        {runs.length ? (
          <>
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>When</TableHead>
                    <TableHead>Customer</TableHead>
                    <TableHead>Branch</TableHead>
                    <TableHead>Result</TableHead>
                    <TableHead>What was done</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {runs.map((run) => (
                    <TableRow key={run.id} className="hover:bg-slate-50/80">
                      <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                        {formatDateTime(run.started_at)}
                      </TableCell>
                      <TableCell className="font-medium text-heading">
                        {run.customer_name}
                      </TableCell>
                      <TableCell className="text-sm text-muted-foreground">
                        {run.branch_name}
                      </TableCell>
                      <TableCell>
                        <StatusBadge value={run.status} />
                      </TableCell>
                      <TableCell className="whitespace-normal text-sm">
                        {run.done.map((item, index) => (
                          <p key={index}>
                            {automationActionNames[item.type as AutomationActionType]}:{' '}
                            {(item.people ?? []).join(', ')}
                          </p>
                        ))}
                        {run.problem ? (
                          <p className="text-rose-700">{automationProblem(run.problem)}</p>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            <TablePagination
              page={page}
              pageSize={pageSize}
              total={total}
              onPageChange={setPage}
              onPageSizeChange={(size) => {
                setPageSize(size);
                setPage(1);
              }}
            />
          </>
        ) : (
          <EmptyState
            bare
            icon={Workflow}
            title="It has not run yet"
            description="Each time it acts, the customer and the result are listed here."
          />
        )}
      </SectionCard>
      <Dialog open={deleting} onOpenChange={setDeleting}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>Delete this rule?</DialogTitle>
            <DialogDescription>
              It stops at once and leaves the list. Follow-ups and tasks it created stay.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleting(false)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={change.isPending}
              onClick={() =>
                change.mutate({ id: rule.id, version: rule.version, state: 'DELETED' })
              }
            >
              Delete rule
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </PageShell>
  );
}
