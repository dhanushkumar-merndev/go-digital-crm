'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, Target, Users } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { BranchPicker } from '@/components/shared/branch-picker';
import { ErrorState } from '@/components/shared/page-states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import {
  fetchStaffTargetReport,
  saveStaffTargets,
  staffTargetErrorMessage,
  staffTargetMetricHelp,
  staffTargetMetricLabels,
  staffTargetMetrics,
  type StaffTargetMetric,
  type StaffTargetPerson,
  type StaffTargetReport,
} from './staff-target-api';

const ALL_TEAMS = 'all';

function currentMonth() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
  })
    .format(new Date())
    .slice(0, 7);
}

function previousMonth(month: string) {
  const [year, value] = month.split('-').map(Number);
  const date = new Date(Date.UTC(year, value - 2, 1));
  return date.toISOString().slice(0, 7);
}

function monthLabel(month: string) {
  const [year, value] = month.split('-').map(Number);
  return new Intl.DateTimeFormat('en-IN', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, value - 1, 1)));
}

function formatCount(value: number) {
  return value.toLocaleString('en-IN');
}

function metricsFor(person: StaffTargetPerson): readonly StaffTargetMetric[] {
  return person.kind === 'TELECALLER' ? ['ENQUIRY'] : staffTargetMetrics;
}

/** Achieved against target: the number, then a thin bar once a target exists. */
export function AchievementCell({ actual, target }: { actual: number; target: number }) {
  const share = target > 0 ? Math.min(100, (actual / target) * 100) : 0;
  return (
    <div className="min-w-20 space-y-1">
      <p className="text-xs tabular-nums">
        <span className="font-semibold text-heading">{formatCount(actual)}</span>
        <span className="text-muted-foreground"> / {target > 0 ? formatCount(target) : '—'}</span>
      </p>
      {target > 0 ? (
        <Progress
          value={share}
          className={cn('h-1.5', actual >= target && '[&>div]:bg-emerald-500')}
          aria-label={`${formatCount(actual)} of ${formatCount(target)}`}
        />
      ) : null}
    </div>
  );
}

function HandoffSummary({ handoffs }: { handoffs: NonNullable<StaffTargetPerson['handoffs']> }) {
  const parts: Array<[string, number]> = [
    ['with Sales', handoffs.with_sales],
    ['test drive', handoffs.test_drive],
    ['quotation', handoffs.quotation],
    ['booked', handoffs.booked],
    ['retailed', handoffs.retailed],
    ['lost', handoffs.lost],
  ];
  return (
    <p className="text-xs text-muted-foreground">
      <span className="font-medium text-heading">
        {formatCount(handoffs.transferred)} transferred
      </span>
      {parts.map(([label, value]) => (
        <span key={label}>
          {' · '}
          {formatCount(value)} {label}
        </span>
      ))}
    </p>
  );
}

function totalsOf(people: StaffTargetPerson[], kind: StaffTargetPerson['kind']) {
  const totals = new Map<StaffTargetMetric, { target: number; actual: number }>();
  for (const person of people) {
    if (person.kind !== kind) continue;
    for (const metric of metricsFor(person)) {
      const cell = person.metrics[metric];
      const sum = totals.get(metric) ?? { target: 0, actual: 0 };
      sum.target += cell?.target ?? 0;
      sum.actual += cell?.actual ?? 0;
      totals.set(metric, sum);
    }
  }
  return totals;
}

/**
 * Monthly targets per Sales Consultant and Telecaller against what they achieved.
 * One component for every role: the server decides whose rows come back (own team,
 * branch, dealership, or the caller alone) and whether the caller may set them.
 */
export function StaffTargetsSection({ className }: { className?: string }) {
  const session = useWorkspaceSession();
  const queryScope = workspaceQueryScope(session);
  const [month, setMonth] = useState(currentMonth);
  const [branchId, setBranchId] = useState<string | null>(null);
  const [teamId, setTeamId] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const queryKey = ['staff-targets', ...queryScope, month, branchId, teamId];
  const report = useQuery({
    queryKey,
    queryFn: ({ signal }) => fetchStaffTargetReport({ month, branchId, teamId }, signal),
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });

  if (report.isPending) {
    return (
      <Card className={cn('shadow-none', className)}>
        <CardHeader>
          <Skeleton className="h-5 w-48" />
          <Skeleton className="h-4 w-72" />
        </CardHeader>
        <CardContent className="space-y-3">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-48 w-full" />
        </CardContent>
      </Card>
    );
  }
  if (report.isError || !report.data) {
    return (
      <ErrorState
        title="Targets are unavailable"
        description="The staff target report could not be loaded for your scope."
        onRetry={() => void report.refetch()}
      />
    );
  }

  const data = report.data;
  const teams = data.teams.filter((team) => !branchId || team.branch_id === branchId);
  const filters = (
    <div className="flex flex-wrap items-center gap-2">
      {data.branches.length > 1 ? (
        <BranchPicker
          branches={data.branches}
          value={branchId}
          allLabel="All branches"
          onChange={(next) => {
            setBranchId(next);
            setTeamId(null);
          }}
        />
      ) : null}
      {teams.length > 1 ? (
        <Select
          value={teamId ?? ALL_TEAMS}
          onValueChange={(next) => setTeamId(next === ALL_TEAMS ? null : next)}
        >
          <SelectTrigger className="w-48" aria-label="Team">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL_TEAMS}>All teams</SelectItem>
            {teams.map((team) => (
              <SelectItem key={team.id} value={team.id}>
                {team.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : null}
      <Input
        aria-label="Target month"
        className="w-40"
        type="month"
        min="2025-01"
        max="2030-12"
        value={month}
        onChange={(event) => setMonth(event.target.value || currentMonth())}
      />
      {data.can_edit && data.people.length ? (
        <Button size="sm" onClick={() => setEditing(true)}>
          <Target className="size-4" />
          Set targets
        </Button>
      ) : null}
    </div>
  );

  if (data.own_only) {
    const person = data.people[0];
    return (
      <Card className={cn('shadow-none', className)}>
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle className="text-base">My targets</CardTitle>
            <CardDescription>
              Set by your Team Manager or Sales Manager for the month.
            </CardDescription>
          </div>
          {filters}
        </CardHeader>
        <CardContent>
          {!person ? (
            <p className="text-sm text-muted-foreground">You are not on a sales team yet.</p>
          ) : (
            <div className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                {metricsFor(person).map((metric) => (
                  <MetricTile
                    key={metric}
                    metric={metric}
                    target={person.metrics[metric]?.target ?? 0}
                    actual={person.metrics[metric]?.actual ?? 0}
                  />
                ))}
              </div>
              {person.handoffs ? (
                <div className="rounded-lg border bg-slate-50/60 p-3">
                  <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-heading-soft">
                    Leads you transferred this month
                  </p>
                  <HandoffSummary handoffs={person.handoffs} />
                </div>
              ) : null}
            </div>
          )}
        </CardContent>
      </Card>
    );
  }

  const consultantTotals = totalsOf(data.people, 'SALES_CONSULTANT');
  const telecallerTotals = totalsOf(data.people, 'TELECALLER').get('ENQUIRY');
  const consultants = data.people.filter((person) => person.kind === 'SALES_CONSULTANT');
  const telecallers = data.people.filter((person) => person.kind === 'TELECALLER');

  return (
    <Card className={cn('shadow-none', className)}>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div>
          <CardTitle className="text-base">Staff targets</CardTitle>
          <CardDescription>
            {data.can_edit
              ? 'Monthly targets for your Sales Consultants and Telecallers, against what they achieved.'
              : 'Monthly targets set by Team Managers and Sales Managers, against what each person achieved. Read-only.'}
          </CardDescription>
        </div>
        {filters}
      </CardHeader>
      <CardContent className="space-y-5">
        {!data.people.length ? (
          <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed py-10 text-center">
            <Users className="size-6 text-muted-foreground" />
            <p className="text-sm font-medium">No Sales Consultants or Telecallers here</p>
            <p className="text-xs text-muted-foreground">
              Add people to a team to give them targets.
            </p>
          </div>
        ) : (
          <>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {staffTargetMetrics.map((metric) => (
                <MetricTile
                  key={metric}
                  metric={metric}
                  target={consultantTotals.get(metric)?.target ?? 0}
                  actual={consultantTotals.get(metric)?.actual ?? 0}
                  caption="Sales Consultants"
                />
              ))}
              {telecallers.length ? (
                <MetricTile
                  metric="ENQUIRY"
                  target={telecallerTotals?.target ?? 0}
                  actual={telecallerTotals?.actual ?? 0}
                  caption="Telecallers · transferred to Sales"
                />
              ) : null}
            </div>

            {consultants.length ? (
              <div>
                <p className="mb-1 text-sm font-medium">Sales Consultants: achieved vs target</p>
                <EChart
                  kind="bar"
                  data={staffTargetMetrics.map((metric) => ({
                    name: staffTargetMetricLabels[metric],
                    value: consultantTotals.get(metric)?.actual ?? 0,
                    secondary: consultantTotals.get(metric)?.target ?? 0,
                  }))}
                  seriesNames={['Achieved', 'Target']}
                />
              </div>
            ) : null}

            {consultants.length ? (
              <PeopleTable title="Sales Consultants" people={consultants} />
            ) : null}
            {telecallers.length ? <PeopleTable title="Telecallers" people={telecallers} /> : null}
          </>
        )}
      </CardContent>
      {data.can_edit ? (
        <TargetEditor
          open={editing}
          onOpenChange={setEditing}
          month={month}
          report={data}
          fetchMonth={(other) => fetchStaffTargetReport({ month: other, branchId, teamId })}
        />
      ) : null}
    </Card>
  );
}

function MetricTile({
  metric,
  target,
  actual,
  caption,
}: {
  metric: StaffTargetMetric;
  target: number;
  actual: number;
  caption?: string;
}) {
  const share = target > 0 ? (actual / target) * 100 : null;
  return (
    <div className="rounded-lg border p-3">
      <div className="flex items-center justify-between gap-2">
        <Tooltip>
          <TooltipTrigger asChild>
            <p
              tabIndex={0}
              className="cursor-help text-xs font-semibold uppercase tracking-wide text-heading-soft"
            >
              {staffTargetMetricLabels[metric]}
            </p>
          </TooltipTrigger>
          <TooltipContent className="max-w-64">{staffTargetMetricHelp[metric]}</TooltipContent>
        </Tooltip>
        {share !== null ? (
          <Badge variant={share >= 100 ? 'success' : share >= 60 ? 'warning' : 'secondary'}>
            {Math.round(share)}%
          </Badge>
        ) : null}
      </div>
      <p className="mt-1 text-xl font-semibold tabular-nums text-heading">
        {formatCount(actual)}
        <span className="text-sm font-normal text-muted-foreground">
          {' '}
          / {target > 0 ? formatCount(target) : 'no target'}
        </span>
      </p>
      {target > 0 ? <Progress value={Math.min(100, share ?? 0)} className="mt-2 h-1.5" /> : null}
      {caption ? <p className="mt-1 text-[11px] text-muted-foreground">{caption}</p> : null}
    </div>
  );
}

function PeopleTable({ title, people }: { title: string; people: StaffTargetPerson[] }) {
  const telecallers = people[0]?.kind === 'TELECALLER';
  const metrics: readonly StaffTargetMetric[] = telecallers ? ['ENQUIRY'] : staffTargetMetrics;
  return (
    <div className="overflow-hidden rounded-lg border">
      <p className="border-b bg-slate-50 px-3 py-2 text-sm font-medium">{title}</p>
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead className="text-[10px] uppercase tracking-wide">Person</TableHead>
            <TableHead className="text-[10px] uppercase tracking-wide">Team</TableHead>
            {metrics.map((metric) => (
              <TableHead key={metric} className="text-[10px] uppercase tracking-wide">
                {telecallers ? 'Enquiry (transferred)' : staffTargetMetricLabels[metric]}
              </TableHead>
            ))}
            {telecallers ? (
              <TableHead className="text-[10px] uppercase tracking-wide">
                Where their transferred leads are now
              </TableHead>
            ) : null}
          </TableRow>
        </TableHeader>
        <TableBody>
          {people.map((person) => (
            <TableRow key={person.user_id}>
              <TableCell className="font-medium">{person.full_name}</TableCell>
              <TableCell className="text-xs text-muted-foreground">
                {person.team_name}
                <span className="block">{person.branch_name}</span>
              </TableCell>
              {metrics.map((metric) => (
                <TableCell key={metric}>
                  <AchievementCell
                    actual={person.metrics[metric]?.actual ?? 0}
                    target={person.metrics[metric]?.target ?? 0}
                  />
                </TableCell>
              ))}
              {telecallers && person.handoffs ? (
                <TableCell>
                  <HandoffSummary handoffs={person.handoffs} />
                </TableCell>
              ) : null}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

type Draft = Record<string, Partial<Record<StaffTargetMetric, string>>>;

function draftFrom(report: StaffTargetReport): Draft {
  const draft: Draft = {};
  for (const person of report.people) {
    draft[person.user_id] = {};
    for (const metric of metricsFor(person)) {
      const target = person.metrics[metric]?.target ?? 0;
      draft[person.user_id][metric] = target > 0 ? String(target) : '';
    }
  }
  return draft;
}

function TargetEditor({
  open,
  onOpenChange,
  month,
  report,
  fetchMonth,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  month: string;
  report: StaffTargetReport;
  fetchMonth: (month: string) => Promise<StaffTargetReport>;
}) {
  const queryClient = useQueryClient();
  const initial = useMemo(() => draftFrom(report), [report]);
  const [draft, setDraft] = useState<Draft>(initial);
  const [copyNote, setCopyNote] = useState<string | null>(null);
  const requestId = useRef<string | null>(null);

  const changes = report.people.flatMap((person) =>
    metricsFor(person).flatMap((metric) => {
      const before = person.metrics[metric]?.target ?? 0;
      const raw = draft[person.user_id]?.[metric] ?? '';
      const value = raw.trim() === '' ? 0 : Number(raw);
      return value === before ? [] : [{ userId: person.user_id, metric, value }];
    }),
  );
  const invalid = changes.some(
    (change) => !Number.isInteger(change.value) || change.value < 0 || change.value > 100000,
  );

  const save = useMutation({
    mutationFn: () => {
      requestId.current ??= globalThis.crypto.randomUUID();
      return saveStaffTargets({ month, rows: changes, requestId: requestId.current });
    },
    meta: { toast: false },
    onSuccess: async () => {
      requestId.current = null;
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['staff-targets'] }),
        queryClient.invalidateQueries({ queryKey: ['target-progress'] }),
        queryClient.invalidateQueries({ queryKey: ['showroom-target'] }),
      ]);
      onOpenChange(false);
    },
  });

  const copyLastMonth = useMutation({
    mutationFn: () => fetchMonth(previousMonth(month)),
    meta: { toast: false },
    onSuccess: (previous) => {
      const next: Draft = { ...draft };
      let copied = 0;
      for (const person of previous.people) {
        if (!next[person.user_id]) continue;
        for (const metric of metricsFor(person)) {
          const target = person.metrics[metric]?.target ?? 0;
          if (target > 0 && metric in next[person.user_id]) {
            next[person.user_id] = { ...next[person.user_id], [metric]: String(target) };
            copied += 1;
          }
        }
      }
      setDraft(next);
      setCopyNote(
        copied ? `Copied ${copied} targets from last month.` : 'Last month had no targets.',
      );
    },
  });

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setDraft(initial);
          setCopyNote(null);
          save.reset();
        }
        onOpenChange(next);
      }}
    >
      <SheetContent className="flex h-full w-full flex-col gap-0 p-0 sm:max-w-5xl">
        <SheetHeader className="border-b p-4">
          <SheetTitle>Set targets · {monthLabel(month)}</SheetTitle>
          <SheetDescription>
            Whole numbers for the month. Telecallers get an Enquiry target only (leads they transfer
            to Sales). Leave a box empty for no target.
          </SheetDescription>
        </SheetHeader>
        <div className="flex-1 overflow-auto p-4">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={copyLastMonth.isPending}
              onClick={() => copyLastMonth.mutate()}
            >
              <Copy className="size-4" />
              Copy last month
            </Button>
            {copyNote ? <p className="text-xs text-muted-foreground">{copyNote}</p> : null}
            {copyLastMonth.isError ? (
              <p className="text-xs text-destructive">Last month could not be loaded.</p>
            ) : null}
          </div>
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="text-[10px] uppercase tracking-wide">Person</TableHead>
                {staffTargetMetrics.map((metric) => (
                  <TableHead key={metric} className="text-[10px] uppercase tracking-wide">
                    {staffTargetMetricLabels[metric]}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {report.people.map((person) => (
                <TableRow key={person.user_id}>
                  <TableCell>
                    <p className="font-medium">{person.full_name}</p>
                    <p className="text-xs text-muted-foreground">
                      {person.kind === 'TELECALLER' ? 'Telecaller' : 'Sales Consultant'} ·{' '}
                      {person.team_name}
                    </p>
                  </TableCell>
                  {staffTargetMetrics.map((metric) =>
                    person.kind === 'TELECALLER' && metric !== 'ENQUIRY' ? (
                      <TableCell key={metric} className="text-center text-xs text-muted-foreground">
                        —
                      </TableCell>
                    ) : (
                      <TableCell key={metric}>
                        <Input
                          inputMode="numeric"
                          aria-label={`${person.full_name} ${staffTargetMetricLabels[metric]} target`}
                          className="h-8 w-20 tabular-nums"
                          value={draft[person.user_id]?.[metric] ?? ''}
                          onChange={(event) => {
                            const value = event.target.value.replace(/[^0-9]/g, '').slice(0, 6);
                            setDraft((current) => ({
                              ...current,
                              [person.user_id]: { ...current[person.user_id], [metric]: value },
                            }));
                          }}
                        />
                      </TableCell>
                    ),
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
        <SheetFooter className="border-t p-4">
          {save.isError ? (
            <p className="mr-auto text-sm text-destructive">
              {staffTargetErrorMessage(save.error)}
            </p>
          ) : (
            <p className="mr-auto text-sm text-muted-foreground">
              {changes.length
                ? `${changes.length} change${changes.length === 1 ? '' : 's'} to save`
                : 'No changes yet'}
            </p>
          )}
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            disabled={!changes.length || invalid || save.isPending}
            onClick={() => save.mutate()}
          >
            {save.isPending ? 'Saving…' : 'Save targets'}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
