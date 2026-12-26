'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  CalendarClock,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Inbox,
  MapPin,
} from 'lucide-react';
import { usePathname, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { KpiGrid, kpiGridColumns } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Button } from '@/components/ui/button';
import { DatePickerInput } from '@/components/ui/date-picker-input';
import { istToday } from '@/components/ui/day-picker';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import type { Metric, PageSpec } from '@/lib/domain';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  conditionGradeLabels,
  fetchExchangeAssignees,
  fetchExchangeEvaluations,
  inspectionPlaceLabels,
  rupees,
  type ConditionGrade,
  type InspectionPlace,
} from './exchange-api';
import { ExchangeCaseSheet } from './exchange-case-sheet';
import { ExchangeStatusBadge, dateOnly, formatRegistration, gapPercent } from './exchange-shared';

// Evaluations (owner plan 2026-12-16): the inspection calendar. A week of inspections booked, by
// day; the requests still waiting for a time; and the cars inspected in the last two weeks with
// the price the desk put on them. Rows open the exchange.

const DAYS = 7;

function addDays(iso: string, days: number) {
  const date = new Date(`${iso}T00:00:00`);
  date.setDate(date.getDate() + days);
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 10);
}

function dayKey(value: string) {
  const date = new Date(value);
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 10);
}

function dayHeading(iso: string, today: string) {
  if (iso === today) return 'Today';
  if (iso === addDays(today, 1)) return 'Tomorrow';
  return new Date(`${iso}T00:00:00`).toLocaleDateString('en-IN', {
    weekday: 'long',
    day: '2-digit',
    month: 'short',
  });
}

function timeOnly(value: string) {
  return new Date(value).toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function ExchangeEvaluations({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const scope = workspaceQueryScope(session);
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const today = istToday();
  const initialFrom = searchParams.get('from');
  const [from, setFrom] = useState(() =>
    initialFrom && /^\d{4}-\d{2}-\d{2}$/.test(initialFrom) ? initialFrom : today,
  );
  const [assignee, setAssignee] = useState(() => searchParams.get('person') ?? '');
  const [openCase, setOpenCase] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ['exchange-evaluations', ...scope, from, assignee],
    queryFn: ({ signal }) =>
      fetchExchangeEvaluations({ branchId: '', assignee, from, days: DAYS }, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const people = useQuery({
    queryKey: ['exchange-assignees', ...scope, ''],
    queryFn: ({ signal }) => fetchExchangeAssignees(null, signal),
    staleTime: 5 * 60_000,
  });

  const syncUrl = (nextFrom: string, nextPerson: string) => {
    const next = new URLSearchParams();
    if (nextFrom && nextFrom !== today) next.set('from', nextFrom);
    if (nextPerson) next.set('person', nextPerson);
    replaceQueryString(pathname, next.toString());
  };
  const changeFrom = (nextFrom: string) => {
    setFrom(nextFrom);
    syncUrl(nextFrom, assignee);
  };
  const changePerson = (nextPerson: string) => {
    setAssignee(nextPerson);
    syncUrl(from, nextPerson);
  };

  const header = (
    <PageHeader
      spec={{ ...spec, primaryAction: undefined }}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={assignee || 'all'}
            onValueChange={(value) => changePerson(value === 'all' ? '' : value)}
          >
            <SelectTrigger className="h-9 w-48 bg-white [&>span]:truncate" aria-label="Person">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Everyone</SelectItem>
              {(people.data ?? []).map((person) => (
                <SelectItem key={person.id} value={person.id}>
                  {person.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <div className="flex items-center gap-1">
            <Button
              variant="outline"
              size="icon"
              className="size-9 bg-white"
              aria-label="Previous week"
              onClick={() => changeFrom(addDays(from, -DAYS))}
            >
              <ChevronLeft className="size-4" />
            </Button>
            <DatePickerInput
              value={from}
              clearable={false}
              aria-label="Week start date"
              onChange={(value) => value && changeFrom(value)}
            />
            <Button
              variant="outline"
              size="sm"
              className="h-9 bg-white"
              disabled={from === today}
              onClick={() => changeFrom(today)}
            >
              This week
            </Button>
            <Button
              variant="outline"
              size="icon"
              className="size-9 bg-white"
              aria-label="Next week"
              onClick={() => changeFrom(addDays(from, DAYS))}
            >
              <ChevronRight className="size-4" />
            </Button>
          </div>
        </div>
      }
    />
  );
  if (query.isPending)
    return (
      <PageShell>
        {header}
        <div className={cn('grid gap-2.5', kpiGridColumns(4))}>
          {Array.from({ length: 4 }, (_, index) => (
            <Skeleton key={index} className="h-[118px] rounded-xl" />
          ))}
        </div>
        <Skeleton className="h-[320px] rounded-xl" />
        <Skeleton className="h-[240px] rounded-xl" />
      </PageShell>
    );
  if (query.isError || !query.data)
    return (
      <PageShell>
        {header}
        <ErrorState
          title="The inspection calendar could not be loaded"
          description="Try again. If it keeps failing, your Exchange permission or branch may have changed."
          reference="GDM-EXCHANGE-EVALUATIONS"
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </PageShell>
    );

  const data = query.data;
  const days = Array.from({ length: DAYS }, (_, index) => addDays(from, index));
  const byDay = new Map<string, typeof data.booked>();
  for (const row of data.booked) {
    const key = dayKey(row.inspection_at);
    byDay.set(key, [...(byDay.get(key) ?? []), row]);
  }
  const overdue = data.booked.filter((row) => !row.inspected && dayKey(row.inspection_at) < today);
  const doneBooked = data.booked.filter((row) => row.inspected).length;
  const evalMetrics: Metric[] = [
    {
      label: 'Booked in week',
      value: String(data.booked.length),
      helper: `${dateOnly(from)} to ${dateOnly(addDays(from, DAYS - 1))}`,
      icon: CalendarClock,
      tone: 'bg-blue-50 text-blue-600',
    },
    {
      label: 'Inspected',
      value: String(doneBooked),
      helper: 'Completed from this week',
      icon: CheckCircle2,
      tone: 'bg-emerald-50 text-emerald-600',
    },
    {
      label: 'Not done',
      value: String(overdue.length),
      helper: 'Booked day passed without inspection',
      icon: CircleAlert,
      tone: overdue.length > 0 ? 'bg-rose-50 text-rose-600' : 'bg-slate-100 text-slate-600',
    },
    {
      label: 'Still to book',
      value: String(data.to_book.length),
      helper: 'Requests waiting for a slot',
      icon: Inbox,
      tone: data.to_book.length > 0 ? 'bg-amber-50 text-amber-600' : 'bg-slate-100 text-slate-600',
    },
  ];

  return (
    <PageShell>
      {header}
      <KpiGrid metrics={evalMetrics} />
      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title={`Inspections · ${dateOnly(from)} to ${dateOnly(addDays(from, DAYS - 1))}`}
          description={`${data.booked.length} booked${overdue.length ? ` · ${overdue.length} not done on their day` : ''}`}
          action={
            <div className="hidden flex-wrap items-center gap-1.5 text-[11px] sm:flex">
              <span className="rounded border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-emerald-800">
                Inspected
              </span>
              <span className="rounded border border-slate-200 bg-white px-2 py-0.5 text-heading">
                Booked
              </span>
              <span className="rounded border border-rose-200 bg-rose-50 px-2 py-0.5 text-rose-800">
                Not done
              </span>
            </div>
          }
          className="min-w-0 xl:col-span-8"
          flush
        >
          <div className={cn('divide-y divide-slate-100', query.isFetching && 'opacity-70')}>
            {days.map((day) => {
              const rows = byDay.get(day) ?? [];
              return (
                <div key={day} className="px-4 py-3">
                  <p
                    className={cn(
                      'mb-1.5 text-xs font-semibold',
                      day === today ? 'text-primary' : 'text-muted-foreground',
                    )}
                  >
                    {dayHeading(day, today)}
                    <span className="ml-1.5 font-normal">· {rows.length || 'none'}</span>
                  </p>
                  {rows.length > 0 ? (
                    <ul className="space-y-1.5">
                      {rows.map((row) => (
                        <li key={row.id}>
                          <button
                            type="button"
                            onClick={() => setOpenCase(row.id)}
                            className={cn(
                              'flex w-full items-center gap-3 rounded-lg border px-3 py-2 text-left hover:bg-slate-50/80',
                              row.inspected
                                ? 'border-emerald-200 bg-emerald-50/40'
                                : day < today
                                  ? 'border-rose-200 bg-rose-50/40'
                                  : 'border-slate-200 bg-white',
                            )}
                          >
                            <span className="w-12 shrink-0 text-sm font-semibold tabular-nums text-heading">
                              {timeOnly(row.inspection_at)}
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-sm text-heading">
                                {row.customer_name} · {row.vehicle ?? 'Old car'}
                                {row.registration
                                  ? ` · ${formatRegistration(row.registration)}`
                                  : ''}
                              </span>
                              <span className="flex items-center gap-1 truncate text-[11px] text-muted-foreground">
                                <MapPin className="size-3 shrink-0" />
                                {row.place
                                  ? (inspectionPlaceLabels[row.place as InspectionPlace] ??
                                    row.place)
                                  : 'Showroom'}
                                {row.address ? ` · ${row.address}` : ''} · {row.case_number}
                              </span>
                            </span>
                            <span className="shrink-0 text-right text-[11px]">
                              <span className="block text-heading">
                                {row.assigned_user_name ?? 'not taken'}
                              </span>
                              <span
                                className={cn(
                                  row.inspected
                                    ? 'text-emerald-700'
                                    : day < today
                                      ? 'text-rose-700'
                                      : 'text-muted-foreground',
                                )}
                              >
                                {row.inspected ? 'Inspected' : day < today ? 'Not done' : 'Booked'}
                              </span>
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              );
            })}
          </div>
        </SectionCard>

        <SectionCard
          title="Still to book"
          description="Asked for a valuation, no inspection time yet"
          className="min-w-0 xl:col-span-4"
          flush
        >
          {data.to_book.length === 0 ? (
            <EmptyState bare title="Every request has an inspection booked" />
          ) : (
            <ul className="divide-y divide-slate-100">
              {data.to_book.map((row) => (
                <li key={row.id}>
                  <button
                    type="button"
                    onClick={() => setOpenCase(row.id)}
                    className="flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left hover:bg-slate-50/80"
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-medium text-heading">
                        {row.customer_name}
                      </span>
                      <span className="block truncate text-[11px] text-muted-foreground">
                        {row.vehicle ?? 'Old car'} · {row.case_number}
                        {row.booking_number ? ` · ${row.booking_number}` : ''}
                      </span>
                    </span>
                    <span className="shrink-0 text-right text-[11px]">
                      <span className="block text-heading">
                        {row.assigned_user_name ?? 'not taken'}
                      </span>
                      <span className="inline-flex items-center gap-1 text-amber-700">
                        <CalendarClock className="size-3" />
                        asked {dateOnly(row.created_at)}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>
      </div>

      <SectionCard
        title="Inspected lately"
        description="Cars inspected in the last two weeks and the price put on them"
        flush
      >
        {data.done.length === 0 ? (
          <EmptyState bare title="No cars inspected in the last two weeks" />
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Case</TableHead>
                  <TableHead>Old car</TableHead>
                  <TableHead>Inspected</TableHead>
                  <TableHead>Condition</TableHead>
                  <TableHead className="text-right">Customer expects</TableHead>
                  <TableHead className="text-right">Our price</TableHead>
                  <TableHead>Stage</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.done.map((row) => {
                  const ourPrice = row.offered_value ?? row.proposed_value;
                  const gap = gapPercent(row.expected_value, ourPrice);
                  return (
                    <TableRow
                      key={row.id}
                      className="cursor-pointer hover:bg-slate-50/80"
                      onClick={() => setOpenCase(row.id)}
                    >
                      <TableCell>
                        <span className="block font-medium text-heading">{row.case_number}</span>
                        <span className="block text-[11px] text-muted-foreground">
                          {row.customer_name}
                        </span>
                      </TableCell>
                      <TableCell className="max-w-52 truncate text-xs">
                        {row.vehicle ?? '—'}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-xs">
                        {dateOnly(row.inspected_at)}
                        <span className="block text-[11px] text-muted-foreground">
                          {row.inspected_by_name ?? '—'}
                        </span>
                      </TableCell>
                      <TableCell className="text-xs">
                        {row.condition_grade
                          ? (conditionGradeLabels[row.condition_grade as ConditionGrade] ??
                            row.condition_grade)
                          : '—'}
                      </TableCell>
                      <TableCell className="text-right text-xs tabular-nums">
                        {rupees(row.expected_value)}
                      </TableCell>
                      <TableCell className="text-right text-xs tabular-nums">
                        <span className="block">{rupees(ourPrice)}</span>
                        {gap !== null && gap > 0 ? (
                          <span className="block text-[11px] text-amber-700">{gap}% below ask</span>
                        ) : null}
                      </TableCell>
                      <TableCell>
                        <ExchangeStatusBadge status={row.status} />
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </SectionCard>
      <ExchangeCaseSheet caseId={openCase} onClose={() => setOpenCase(null)} />
    </PageShell>
  );
}
