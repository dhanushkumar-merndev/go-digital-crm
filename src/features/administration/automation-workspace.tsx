'use client';

import { useState } from 'react';
import Link from 'next/link';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleAlert, CirclePause, Play, Plus, Search, Workflow, Wrench } from 'lucide-react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { StatusBadge } from '@/components/shared/status-badge';
import { TablePagination, type TablePageSize } from '@/components/shared/table-pagination';
import { AutomationWorkspaceSkeleton } from '@/components/skeletons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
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
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { PageSpec } from '@/lib/domain';
import { formatDateTime } from '@/lib/format';
import { AutomationRuleDialog } from './automation-rule-dialog';
import {
  actionText,
  automationErrors,
  automationEvents,
  automationKey,
  conditionText,
  fetchAutomations,
  setAutomationState,
  type AutomationEvent,
  type AutomationRule,
  type AutomationStatusFilter,
} from './automation-workspace-api';

const statusNames: Record<AutomationStatusFilter, string> = {
  ALL: 'All rules',
  ON: 'Switched on',
  OFF: 'Switched off',
  NEEDS_SETUP: 'Set up again',
};

export function AutomationWorkspace({ spec, role }: { spec: PageSpec; role: string }) {
  const session = useWorkspaceSession();
  const client = useQueryClient();
  const [searchInput, setSearchInput] = useState('');
  const search = useDebouncedValue(searchInput, 300);
  const [status, setStatus] = useState<AutomationStatusFilter>('ALL');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<TablePageSize>(25);
  const [editing, setEditing] = useState<AutomationRule | 'new' | null>(null);
  const query = useQuery({
    queryKey: [...automationKey, ...workspaceQueryScope(session), page, pageSize, search, status],
    queryFn: ({ signal }) => fetchAutomations({ page, pageSize, search, status }, signal),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
  const refresh = () => client.invalidateQueries({ queryKey: automationKey });
  const toggle = useMutation({
    meta: { toast: false },
    mutationFn: setAutomationState,
    onSuccess: (_, { state }) =>
      toast.add({
        type: 'success',
        title: state === 'ON' ? 'Rule switched on' : 'Rule switched off',
        description:
          state === 'ON'
            ? 'It acts on what happens from now on.'
            : 'Work it already created stays as it is.',
      }),
    onError: (error) =>
      toast.add({
        type: 'error',
        title: 'Rule not changed',
        description: platformErrorText(error, automationErrors),
      }),
    onSettled: refresh,
  });

  if (query.isPending) return <AutomationWorkspaceSkeleton />;
  if (query.isError)
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          title="Automation rules could not be loaded"
          description="Try again in a moment."
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </PageShell>
    );
  const { records, kpis, total } = query.data;
  const filtered = Boolean(search) || status !== 'ALL';
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        actions={
          <Button onClick={() => setEditing('new')}>
            <Plus /> New rule
          </Button>
        }
      />
      <KpiGrid
        metrics={[
          { label: 'Switched on', value: kpis.on.toLocaleString('en-IN'), icon: Play },
          {
            label: 'Switched off',
            value: kpis.off.toLocaleString('en-IN'),
            icon: CirclePause,
            helper: kpis.needs_setup ? `${kpis.needs_setup} more to set up again` : undefined,
          },
          {
            label: 'Runs, last 30 days',
            value: kpis.runs_30d.toLocaleString('en-IN'),
            icon: Workflow,
          },
          {
            label: 'Failed runs, last 7 days',
            value: kpis.failed_7d.toLocaleString('en-IN'),
            icon: CircleAlert,
            helper: kpis.skipped_7d
              ? `${kpis.skipped_7d.toLocaleString('en-IN')} skipped at the hourly limit`
              : undefined,
          },
        ]}
      />
      <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
        <div className="flex flex-wrap gap-3 border-b p-3">
          <div className="relative min-w-56 flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={searchInput}
              aria-label="Search rules"
              className="pl-9"
              placeholder="Rule name"
              onChange={(event) => {
                setSearchInput(event.target.value);
                setPage(1);
              }}
            />
          </div>
          <Select
            value={status}
            onValueChange={(value) => {
              setStatus(value as AutomationStatusFilter);
              setPage(1);
            }}
          >
            <SelectTrigger className="w-44 [&>span]:truncate" aria-label="Status">
              <SelectValue>{statusNames[status]}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {Object.entries(statusNames).map(([value, label]) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {searchInput || status !== 'ALL' ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setSearchInput('');
                setStatus('ALL');
                setPage(1);
              }}
            >
              Clear filters
            </Button>
          ) : null}
        </div>
        {records.length ? (
          <>
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Rule</TableHead>
                    <TableHead>When</TableHead>
                    <TableHead>Then</TableHead>
                    <TableHead>Last run</TableHead>
                    <TableHead>On</TableHead>
                    <TableHead className="text-right">Action</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {records.map((rule) => (
                    <TableRow key={rule.id} className="hover:bg-slate-50/80">
                      <TableCell className="whitespace-normal">
                        <Link
                          href={`/${role}/automation-rules/${rule.id}`}
                          className="font-medium text-blue-700 hover:underline"
                        >
                          {rule.name}
                        </Link>
                        <p className="text-xs text-muted-foreground">
                          {rule.branch_name ?? 'All branches'}
                        </p>
                      </TableCell>
                      {rule.needs_setup ? (
                        <TableCell
                          colSpan={2}
                          className="whitespace-normal text-xs text-muted-foreground"
                        >
                          <Badge variant="warning">Set up again</Badge> It was typed as text and
                          never ran: {rule.old_text}
                        </TableCell>
                      ) : (
                        <>
                          <TableCell className="whitespace-normal">
                            <p className="text-sm">
                              {automationEvents[rule.event_type as AutomationEvent]}
                            </p>
                            <p className="text-xs text-muted-foreground">{conditionText(rule)}</p>
                          </TableCell>
                          <TableCell className="whitespace-normal text-sm">
                            {rule.actions.map((action, index) => (
                              <p key={index}>{actionText(action, query.data.roles)}</p>
                            ))}
                          </TableCell>
                        </>
                      )}
                      <TableCell className="text-xs text-muted-foreground">
                        {rule.last_run_at ? (
                          <>
                            <StatusBadge value={rule.last_status ?? ''} />
                            <p className="mt-1">{formatDateTime(rule.last_run_at)}</p>
                            <p>
                              {rule.runs_30d.toLocaleString('en-IN')} done
                              {rule.failed_30d ? `, ${rule.failed_30d} failed` : ''} in 30 days
                            </p>
                          </>
                        ) : (
                          'Not yet'
                        )}
                      </TableCell>
                      <TableCell>
                        <Switch
                          checked={rule.enabled}
                          aria-label={`${rule.name} on or off`}
                          disabled={!rule.can_edit || rule.needs_setup || toggle.isPending}
                          onCheckedChange={(on) =>
                            toggle.mutate({
                              id: rule.id,
                              version: rule.version,
                              state: on ? 'ON' : 'OFF',
                            })
                          }
                        />
                      </TableCell>
                      <TableCell className="text-right">
                        {rule.can_edit ? (
                          <Button size="sm" variant="outline" onClick={() => setEditing(rule)}>
                            {rule.needs_setup ? <Wrench /> : null}
                            {rule.needs_setup ? 'Set up' : 'Edit'}
                          </Button>
                        ) : (
                          <span className="text-xs text-muted-foreground">View only</span>
                        )}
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
            title={filtered ? 'No rule matches' : 'No rules yet'}
            description={
              filtered
                ? 'Change the search or the status.'
                : 'For example: when a test drive is completed, create a follow-up for its owner one day later.'
            }
          />
        )}
      </Card>
      {editing ? (
        <AutomationRuleDialog
          rule={editing === 'new' ? null : editing}
          options={query.data}
          onClose={() => setEditing(null)}
          onSaved={refresh}
        />
      ) : null}
    </PageShell>
  );
}
