'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil } from 'lucide-react';
import { useMemo, useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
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
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { toast } from '@/components/ui/toast';
import type { PageSpec } from '@/lib/domain';
import { formatCompactCurrency, formatNumber } from '@/lib/format';
import { fetchGoals, saveGoals, type GoalMetric, type OwnerGoals } from './owner-desk-api';
import {
  ChartCard,
  monthName,
  OwnerBody,
  ownerColors,
  OwnerRecordsProvider,
  Switcher,
} from './owner-parts';

type Branch = OwnerGoals['branches'][number];
const metricNames: Record<GoalMetric, string> = {
  BOOKINGS: 'bookings',
  DELIVERIES: 'cars delivered',
  VALUE: 'booking value',
};
/** The dealership's year runs April to March. */
const currentYear = () => {
  const now = new Date();
  return now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
};
const yearName = (year: number) => `April ${year} – March ${year + 1}`;
const sum = (values: Array<number | null>) =>
  values.reduce<number>((total, value) => total + (value ?? 0), 0);

export function OwnerGoalsPage({ spec }: { spec: PageSpec }) {
  return (
    <OwnerRecordsProvider>
      <Goals spec={spec} />
    </OwnerRecordsProvider>
  );
}

function Goals({ spec }: { spec: PageSpec }) {
  const scope = workspaceQueryScope(useWorkspaceSession());
  const [metric, setMetric] = useState<GoalMetric>('BOOKINGS');
  const [thisYear] = useState(currentYear);
  const [year, setYear] = useState(thisYear);
  const [editing, setEditing] = useState<Branch | null>(null);
  const goals = useQuery({
    queryKey: ['owner-goals', ...scope, metric, year],
    queryFn: ({ signal }) => fetchGoals(metric, year, signal),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="What each showroom should reach this year, and where it stands."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Switcher
              options={[
                ['BOOKINGS', 'Bookings'],
                ['DELIVERIES', 'Deliveries'],
                ['VALUE', 'Value'],
              ]}
              value={metric}
              onChange={setMetric}
            />
            <Select value={String(year)} onValueChange={(next) => setYear(Number(next))}>
              <SelectTrigger className="h-8 w-[190px] text-xs" aria-label="Year">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {[thisYear + 1, thisYear, thisYear - 1].map((option) => (
                  <SelectItem key={option} value={String(option)}>
                    {yearName(option)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        }
      />
      <OwnerBody query={goals} what="Goals" reference="GDM-OWNER-GOALS">
        {(data) => (
          <>
            <YearChart data={data} />
            <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
              {data.branches.map((branch) => (
                <BranchGoal
                  key={branch.branch_id}
                  branch={branch}
                  data={data}
                  onEdit={() => setEditing(branch)}
                />
              ))}
            </div>
          </>
        )}
      </OwnerBody>
      <Sheet open={Boolean(editing)} onOpenChange={(open) => (open ? null : setEditing(null))}>
        <SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-md">
          {editing && goals.data ? (
            <GoalForm
              key={`${editing.branch_id}:${metric}:${year}`}
              branch={editing}
              data={goals.data}
              onClose={() => setEditing(null)}
            />
          ) : null}
        </SheetContent>
      </Sheet>
    </PageShell>
  );
}

const show = (metric: GoalMetric, value: number) =>
  metric === 'VALUE' ? formatCompactCurrency(value) : formatNumber(value);

/** Goal and result added up month by month: the gap between the lines is what is missing. */
function YearChart({ data }: { data: OwnerGoals }) {
  const chart = useMemo(() => {
    const months = data.branches[0]?.months ?? [];
    const rows: Array<{ name: string; goal: number; actual: number | null }> = [];
    let goal = 0;
    let actual = 0;
    months.forEach((month, index) => {
      goal += sum(data.branches.map((branch) => branch.months[index]!.goal));
      actual += sum(data.branches.map((branch) => branch.months[index]!.actual));
      rows.push({
        name: monthName(month.month),
        goal: Math.round(goal),
        actual: month.month <= data.today ? Math.round(actual) : null,
      });
    });
    return {
      data: rows.map((row) => ({ name: row.name, value: 0 })),
      series: [
        // A month that has not come yet draws nothing, not a flat line.
        { name: 'Reached', values: rows.map((row) => row.actual as number) },
        { name: 'Goal', values: rows.map((row) => row.goal) },
      ],
      hasGoal: goal > 0,
    };
  }, [data]);
  return (
    <ChartCard
      title={`Goal and ${metricNames[data.metric]} so far`}
      description={
        chart.hasGoal
          ? `All showrooms added up, ${yearName(data.year)}`
          : 'Set a goal below to see how far you are'
      }
      empty={!data.branches.length}
      emptyText="No showroom yet"
    >
      <EChart
        kind="line"
        money={data.metric === 'VALUE'}
        data={chart.data}
        series={chart.series}
        colors={goalColors}
        legendPosition="bottom"
        className="h-[300px]"
      />
    </ChartCard>
  );
}
const goalColors = [ownerColors.main, '#94a3b8'];

function BranchGoal({
  branch,
  data,
  onEdit,
}: {
  branch: Branch;
  data: OwnerGoals;
  onEdit: () => void;
}) {
  const goal = sum(branch.months.map((month) => month.goal));
  const actual = sum(branch.months.map((month) => month.actual));
  const due = branch.months.filter((month) => month.month <= data.today);
  // The month still running counts for the share of it that has passed.
  const day = Number(data.today.slice(8, 10));
  const expected = due.reduce((total, month) => {
    const running = month.month.slice(0, 7) === data.today.slice(0, 7);
    const length = new Date(
      Number(month.month.slice(0, 4)),
      Number(month.month.slice(5, 7)),
      0,
    ).getDate();
    return total + (month.goal ?? 0) * (running ? day / length : 1);
  }, 0);
  const share = goal ? Math.round((actual / goal) * 100) : 0;
  const pace = expected ? actual / expected : null;
  const tone =
    pace === null
      ? '#94a3b8'
      : pace >= 1
        ? ownerColors.good
        : pace >= 0.8
          ? ownerColors.watch
          : ownerColors.act;
  return (
    <div className="rounded-xl border bg-card p-4">
      <div className="flex items-start justify-between gap-2">
        <p className="text-sm font-semibold text-heading">{branch.name}</p>
        <Button type="button" variant="outline" size="sm" className="h-7 text-xs" onClick={onEdit}>
          <Pencil className="size-3" /> {goal ? 'Change' : 'Set goal'}
        </Button>
      </div>
      <p className="mt-2 text-2xl font-bold tabular-nums text-heading">
        {show(data.metric, actual)}
        <span className="text-sm font-medium text-muted-foreground">
          {goal ? ` of ${show(data.metric, goal)}` : ` ${metricNames[data.metric]}`}
        </span>
      </p>
      <Progress
        value={Math.min(share, 100)}
        className="mt-3 h-2.5"
        style={{ '--primary': tone } as React.CSSProperties}
        aria-label={`${branch.name}: ${share}% of the year's goal`}
      />
      <p className="mt-2 text-xs" style={{ color: goal ? tone : undefined }}>
        {!goal
          ? 'No goal for this year'
          : pace === null
            ? `${share}% of the year`
            : pace >= 1
              ? `${share}% of the year, ahead of plan`
              : `${share}% of the year, ${show(data.metric, Math.ceil(expected - actual))} behind plan`}
      </p>
    </div>
  );
}

function GoalForm({
  branch,
  data,
  onClose,
}: {
  branch: Branch;
  data: OwnerGoals;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const [months, setMonths] = useState(() =>
    branch.months.map((month) => (month.goal === null ? '' : String(month.goal))),
  );
  const [yearly, setYearly] = useState(() => {
    const total = sum(branch.months.map((month) => month.goal));
    return total ? String(total) : '';
  });
  const values = months.map((text) => (text.trim() === '' ? null : Number(text)));
  const wrong = values.some((value) => value !== null && (!Number.isFinite(value) || value < 0));
  const save = useMutation({
    meta: { toast: false },
    mutationFn: () => saveGoals(data.metric, data.year, branch.branch_id, values),
    onSuccess: () => {
      toast.add({ type: 'success', title: `Goal saved for ${branch.name}` });
      void client.invalidateQueries({ queryKey: ['owner-goals'] });
      onClose();
    },
  });
  const total = sum(values);
  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      <SheetHeader className="border-b">
        <SheetTitle>{branch.name}</SheetTitle>
        <SheetDescription>
          Goal for {metricNames[data.metric]}, {yearName(data.year)}
        </SheetDescription>
      </SheetHeader>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        <div className="grid gap-1.5">
          <Label htmlFor="goal-year">For the whole year</Label>
          <Input
            id="goal-year"
            inputMode="numeric"
            value={yearly}
            maxLength={13}
            onChange={(event) => {
              const text = event.target.value.replace(/\D/g, '');
              setYearly(text);
              if (!text) return setMonths(Array(12).fill(''));
              // Split evenly; what does not divide goes to the first months.
              const whole = Number(text);
              const each = Math.floor(whole / 12);
              setMonths(
                Array.from({ length: 12 }, (_, index) =>
                  String(each + (index < whole - each * 12 ? 1 : 0)),
                ),
              );
            }}
          />
          <p className="text-[11px] text-muted-foreground">
            Shared equally over the months. Change any month below, such as Diwali.
          </p>
        </div>
        <div className="grid grid-cols-2 gap-3">
          {branch.months.map((month, index) => (
            <div key={month.month} className="grid gap-1">
              <Label htmlFor={`goal-${index}`} className="text-xs">
                {monthName(month.month)}
                <span className="font-normal text-muted-foreground">
                  {month.month <= data.today ? ` · ${show(data.metric, month.actual)} done` : ''}
                </span>
              </Label>
              <Input
                id={`goal-${index}`}
                inputMode="numeric"
                maxLength={12}
                value={months[index]}
                onChange={(event) => {
                  const next = [...months];
                  next[index] = event.target.value.replace(/\D/g, '');
                  setMonths(next);
                  setYearly(String(sum(next.map((text) => (text ? Number(text) : null))) || ''));
                }}
              />
            </div>
          ))}
        </div>
        {save.isError ? (
          <p role="alert" className="text-sm text-destructive">
            The goal was not saved. Try again.
          </p>
        ) : null}
      </div>
      <div className="flex items-center justify-between gap-3 border-t p-4">
        <p className="text-sm font-semibold text-heading">
          {show(data.metric, total)}{' '}
          <span className="font-normal text-muted-foreground">in total</span>
        </p>
        <Button type="submit" disabled={save.isPending || wrong}>
          {save.isPending ? 'Saving…' : 'Save goal'}
        </Button>
      </div>
    </form>
  );
}
