'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { useHasAllBranches } from '@/components/providers/workspace-session-provider';
import { ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Button } from '@/components/ui/button';
import { DatePickerInput } from '@/components/ui/date-picker-input';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import { platformErrorText } from '@/features/platform/reason-dialog';
import { formatDate } from '@/lib/format';
import {
  addHoliday,
  fetchWorkingTime,
  removeHoliday,
  setOpenHoursOnly,
  workingTimeKey,
} from './working-time-api';

const every = 'every';
const errors = {
  INVALID_HOLIDAY: 'Choose a day from today on, and give the holiday a name.',
  HOLIDAY_EXISTS: 'That day is already a holiday there.',
  HOLIDAY_NOT_FOUND: 'This holiday was already removed.',
  ALL_BRANCHES_REQUIRED: 'Only an all-branches admin can change this for every branch.',
  BRANCH_NOT_IN_SCOPE: 'This branch is outside your access.',
};

/** Lead & Assignment Settings: whether response times count open hours only, and the holidays. */
export function WorkingTimeCard() {
  const client = useQueryClient();
  const allBranches = useHasAllBranches();
  const [branch, setBranch] = useState<string | null>(null);
  const [date, setDate] = useState('');
  const [name, setName] = useState('');
  const query = useQuery({
    queryKey: workingTimeKey,
    queryFn: ({ signal }) => fetchWorkingTime(signal),
  });
  const settle = {
    meta: { toast: false },
    onError: (error: unknown) =>
      toast.add({ type: 'error', title: platformErrorText(error, errors) }),
    onSettled: () => client.invalidateQueries({ queryKey: workingTimeKey }),
  };
  const toggle = useMutation({
    ...settle,
    mutationFn: setOpenHoursOnly,
    onSuccess: (_result, enabled) =>
      toast.add({
        type: 'success',
        title: enabled
          ? 'New leads now count open hours only'
          : 'New leads now count every hour again',
      }),
  });
  const add = useMutation({
    ...settle,
    mutationFn: addHoliday,
    onSuccess: () => {
      setDate('');
      setName('');
      toast.add({ type: 'success', title: 'Holiday added' });
    },
  });
  const remove = useMutation({ ...settle, mutationFn: removeHoliday });
  const data = query.data;
  const unset = data?.branches.filter((item) => !item.hours_set) ?? [];
  const place = branch ?? (allBranches ? every : (data?.branches[0]?.id ?? ''));
  return (
    <SectionCard
      title="Working hours and holidays"
      description="A lead that comes in at night or on a holiday need not turn SLA Risk before you open."
    >
      {query.isPending ? (
        <Skeleton className="h-40 w-full" />
      ) : query.isError || !data ? (
        <ErrorState
          title="Working hours could not be loaded"
          description="Try again in a moment."
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : (
        <div className="grid gap-5">
          <div>
            <label className="flex items-center gap-3 text-sm font-medium">
              <Switch
                checked={data.open_hours_only}
                disabled={!allBranches || toggle.isPending}
                onCheckedChange={(enabled) => toggle.mutate(enabled)}
              />
              Count open hours only
            </label>
            <p className="mt-1.5 text-sm text-muted-foreground">
              For the first-call alert and the lead SLA, from the next lead on. Each branch&apos;s
              hours are set in Branches.
            </p>
            {data.open_hours_only && unset.length ? (
              <p className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
                No hours set, so every hour still counts in: {unset.map((b) => b.name).join(', ')}.
              </p>
            ) : null}
          </div>
          <div>
            <h3 className="text-sm font-semibold">Holidays</h3>
            {data.holidays.length ? (
              <ul className="mt-2 divide-y rounded-lg border text-sm">
                {data.holidays.map((holiday) => (
                  <li key={holiday.id} className="flex items-center gap-3 px-3 py-2">
                    <span className="w-28 shrink-0 tabular-nums">
                      {formatDate(holiday.holiday_on)}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-medium">{holiday.name}</span>
                    <span className="text-muted-foreground">
                      {holiday.branch_name ?? 'Every branch'}
                    </span>
                    {allBranches || holiday.branch_id ? (
                      <Button
                        size="icon"
                        variant="ghost"
                        className="size-8 text-red-600"
                        aria-label={`Remove ${holiday.name}`}
                        disabled={remove.isPending}
                        onClick={() => remove.mutate(holiday.id)}
                      >
                        <Trash2 className="size-4" />
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-1 text-sm text-muted-foreground">No holidays coming up.</p>
            )}
            <form
              className="mt-3 flex flex-wrap items-end gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                add.mutate({ branchId: place === every ? null : place, date, name });
              }}
            >
              <div className="grid gap-1.5">
                <Label htmlFor="holiday-date">Date</Label>
                <DatePickerInput
                  id="holiday-date"
                  className="w-44"
                  clearable={false}
                  value={date}
                  onChange={setDate}
                />
              </div>
              <div className="grid min-w-48 flex-1 gap-1.5">
                <Label htmlFor="holiday-name">Name</Label>
                <Input
                  id="holiday-name"
                  required
                  minLength={2}
                  maxLength={80}
                  placeholder="Republic Day"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="holiday-branch">Branch</Label>
                <Select value={place} onValueChange={setBranch}>
                  <SelectTrigger id="holiday-branch" className="w-52 [&>span]:truncate">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {allBranches ? <SelectItem value={every}>Every branch</SelectItem> : null}
                    {data.branches.map((item) => (
                      <SelectItem key={item.id} value={item.id}>
                        {item.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <Button type="submit" variant="outline" disabled={add.isPending || !place || !date}>
                <Plus className="size-4" /> Add holiday
              </Button>
            </form>
          </div>
        </div>
      )}
    </SectionCard>
  );
}
