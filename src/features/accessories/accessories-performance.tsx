'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  ClipboardCheck,
  Clock3,
  Hammer,
  IndianRupee,
  ListChecks,
  Plus,
  ShoppingBag,
  Timer,
  Trash2,
  Wrench,
} from 'lucide-react';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { FormDialogField } from '@/components/shared/form-dialog';
import { KpiGrid, kpiGridColumns } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { PerformanceDateRangeSelector } from '@/components/shared/performance-date-range-selector';
import { SectionCard } from '@/components/shared/section-card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Progress } from '@/components/ui/progress';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import type { Metric, PageSpec } from '@/lib/domain';
import { formatDayMonth } from '@/lib/format';
import { performanceRangeForLastDays, performanceRangeLabel } from '@/lib/performance-date-range';
import {
  DASHBOARD_QUERY_GC_TIME_MS,
  DASHBOARD_QUERY_STALE_TIME_MS,
} from '@/lib/query/cache-policy';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  fetchAccessoriesPerformance,
  fetchAccessoriesSettings,
  rupees,
  saveAccessoriesSettings,
  type AccessoriesSettings,
} from './accessories-api';
import { dateTime, useAccessoriesAction } from './accessories-shared';

function percent(value: number | null) {
  return value === null ? '—' : `${value}%`;
}

function browserTimezone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata';
}

/** My Performance for the Accessories desk; the Manager can switch to anyone and edit settings. */
export function AccessoriesPerformance({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const [range, setRange] = useState(() => performanceRangeForLastDays(30));
  const [person, setPerson] = useState<{ id: string; name: string } | null>(null);
  const query = useQuery({
    queryKey: [
      'accessories',
      'performance',
      ...workspaceQueryScope(session),
      range.from,
      range.to,
      person?.id ?? '',
    ],
    queryFn: ({ signal }) =>
      fetchAccessoriesPerformance(
        { from: range.from, to: range.to, userId: person?.id ?? null, timezone: browserTimezone() },
        signal,
      ),
    staleTime: DASHBOARD_QUERY_STALE_TIME_MS,
    gcTime: DASHBOARD_QUERY_GC_TIME_MS,
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const people = query.data?.people ?? null;
  const header = (
    <PageHeader
      spec={{ ...spec, primaryAction: undefined }}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          {people && people.length > 0 ? (
            <Select
              value={person?.id ?? 'mine'}
              onValueChange={(value) => {
                if (value === 'mine') setPerson(null);
                else {
                  const found = people.find((item) => item.user_id === value);
                  if (found) setPerson({ id: found.user_id, name: found.name });
                }
              }}
            >
              <SelectTrigger
                className="h-9 w-56 gap-2 bg-white [&>span]:truncate"
                aria-label="Accessories person"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="mine">My performance</SelectItem>
                {people.map((row) => (
                  <SelectItem key={row.user_id} value={row.user_id}>
                    {row.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}
          <PerformanceDateRangeSelector value={range} onChange={setRange} />
        </div>
      }
    />
  );
  if (query.isPending)
    return (
      <PageShell>
        {header}
        <div className={cn('grid gap-2.5', kpiGridColumns(4))}>
          {Array.from({ length: 8 }, (_, index) => (
            <Skeleton key={index} className="h-[118px] rounded-xl" />
          ))}
        </div>
        <Skeleton className="h-[320px] rounded-xl" />
      </PageShell>
    );
  if (query.isError || !query.data)
    return (
      <PageShell>
        {header}
        <ErrorState
          title="Performance is not available"
          description="Your Accessories permission or branch needs attention."
          reference="GDM-ACCESSORIES-PERFORMANCE"
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </PageShell>
    );
  const data = query.data;
  const k = data.kpis;
  const label = performanceRangeLabel(range);
  const metrics: Metric[] = [
    {
      label: 'Jobs done',
      value: String(k.jobs_done),
      helper: `Fitted and checked ${label}`,
      icon: Wrench,
      tone: 'bg-blue-50 text-blue-600',
    },
    {
      label: 'On time',
      value: percent(k.on_time),
      helper: 'Done by the fit-by date',
      icon: Timer,
      tone: 'bg-emerald-50 text-emerald-600',
    },
    {
      label: 'Passed QC first time',
      value: percent(k.qc_first_time),
      helper: 'No rework needed',
      icon: ClipboardCheck,
      tone: 'bg-violet-50 text-violet-600',
    },
    {
      label: 'Items fitted',
      value: String(k.items_fitted),
      helper: 'Fitted on delivered or ready cars',
      icon: Hammer,
      tone: 'bg-teal-50 text-teal-600',
    },
    {
      label: 'Time to fit',
      value: k.average_hours_to_fit === null ? '—' : `${k.average_hours_to_fit} h`,
      helper: 'Average start to fitted',
      icon: Clock3,
      tone: 'bg-indigo-50 text-indigo-600',
    },
    {
      label: 'Counter sales',
      value: rupees(k.counter_sales_value),
      helper: `${k.counter_sales} ${k.counter_sales === 1 ? 'sale' : 'sales'}`,
      icon: ShoppingBag,
      tone: 'bg-cyan-50 text-cyan-600',
    },
    {
      label: 'Added after booking',
      value: rupees(k.added_value),
      helper: 'Items customers asked for later',
      icon: IndianRupee,
      tone: 'bg-orange-50 text-orange-600',
    },
    {
      label: 'Open now',
      value: String(k.jobs_open_now),
      helper: 'Jobs with this person',
      icon: ListChecks,
      tone: 'bg-amber-50 text-amber-600',
    },
  ];
  const quiet = data.daily.every((row) => row.jobs === 0 && row.sales === 0);
  const rateBars = [
    {
      label: 'Jobs done on time',
      percent: k.on_time ?? 0,
      hasData: k.on_time !== null,
      detail: `${k.jobs_done} jobs done`,
    },
    {
      label: 'Passed QC first time',
      percent: k.qc_first_time ?? 0,
      hasData: k.qc_first_time !== null,
      detail: 'No rework needed',
    },
  ];
  const teamMaxDone = Math.max(1, ...(data.people ?? []).map((row) => row.jobs_done));

  return (
    <PageShell>
      {header}
      {person ? (
        <div className="flex items-center justify-between rounded-lg border border-blue-200 bg-blue-50/60 px-3 py-2 text-sm text-blue-900">
          <span>
            Showing <span className="font-medium">{person.name}</span>
          </span>
          <Button variant="ghost" size="sm" onClick={() => setPerson(null)}>
            Back to mine
          </Button>
        </div>
      ) : null}
      <KpiGrid metrics={metrics} className="xl:grid-cols-4" />
      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard title="Work by day" description={label} className="min-w-0 xl:col-span-7">
          {quiet ? (
            <EmptyState bare title="No jobs done or counter sales in this period" />
          ) : (
            <EChart
              kind="line"
              data={data.daily.map((row) => ({
                name: formatDayMonth(row.day),
                value: row.jobs,
                secondary: Math.round(row.sales),
              }))}
              seriesNames={['Jobs done', 'Counter sales (₹)']}
              className="h-[260px]"
            />
          )}
        </SectionCard>
        <SectionCard title="How fitting goes" description={label} className="min-w-0 xl:col-span-5">
          <div className="flex h-full flex-col justify-center space-y-5 py-1">
            {rateBars.map((rate) => (
              <div key={rate.label} className="space-y-1.5">
                <div className="flex items-baseline justify-between gap-3 text-xs">
                  <span className="font-medium text-heading-soft">{rate.label}</span>
                  <span className="shrink-0 tabular-nums">
                    <span className="font-semibold text-heading">
                      {rate.hasData ? `${rate.percent}%` : '—'}
                    </span>
                    <span className="ml-1.5 text-[11px] text-muted-foreground">
                      ({rate.detail})
                    </span>
                  </span>
                </div>
                <Progress className="h-2 bg-slate-100" value={rate.hasData ? rate.percent : 0} />
              </div>
            ))}
          </div>
        </SectionCard>
      </div>
      {data.people ? (
        <SectionCard
          title="Each person"
          description="Everyone on the Accessories desk in your branches"
          flush
        >
          {data.people.length === 0 ? (
            <EmptyState bare title="No Accessories people in your branches" />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Person</TableHead>
                    <TableHead className="text-right">Jobs done</TableHead>
                    <TableHead className="text-right">On time</TableHead>
                    <TableHead className="text-right">QC fails</TableHead>
                    <TableHead className="text-right">Counter sales</TableHead>
                    <TableHead className="text-right">Added after booking</TableHead>
                    <TableHead className="text-right">Open now</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.people.map((row) => {
                    const active = person?.id === row.user_id;
                    return (
                      <TableRow
                        key={row.user_id}
                        className={cn(
                          'cursor-pointer hover:bg-slate-50/80',
                          active && 'bg-blue-50/50',
                        )}
                        onClick={() => setPerson({ id: row.user_id, name: row.name })}
                      >
                        <TableCell className="font-medium text-heading">{row.name}</TableCell>
                        <TableCell className="text-right tabular-nums">
                          <div className="flex items-center justify-end gap-2">
                            <Progress
                              className="hidden h-1.5 w-14 bg-slate-100 sm:block"
                              value={Math.min(Math.round((row.jobs_done / teamMaxDone) * 100), 100)}
                            />
                            <span>{row.jobs_done}</span>
                          </div>
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {percent(row.on_time)}
                        </TableCell>
                        <TableCell
                          className={cn(
                            'text-right tabular-nums',
                            row.qc_fails > 0 && 'text-rose-700',
                          )}
                        >
                          {row.qc_fails}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {rupees(row.counter_sales_value)}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {rupees(row.added_value)}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">{row.open_now}</TableCell>
                        <TableCell className="text-right">
                          <Button
                            variant={active ? 'secondary' : 'ghost'}
                            size="sm"
                            className="h-7"
                            onClick={(event) => {
                              event.stopPropagation();
                              setPerson(active ? null : { id: row.user_id, name: row.name });
                            }}
                          >
                            {active ? 'Viewing' : 'View'}
                          </Button>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          )}
        </SectionCard>
      ) : null}
      {data.is_lead ? <AccessoriesSettingsCard /> : null}
    </PageShell>
  );
}

/** The Accessories Manager's settings, saved per dealership. */
export function AccessoriesSettingsCard() {
  const session = useWorkspaceSession();
  const query = useQuery({
    queryKey: ['accessories', 'settings', ...workspaceQueryScope(session)],
    queryFn: ({ signal }) => fetchAccessoriesSettings(signal),
    retry: retryRpcRead,
  });
  if (query.isPending) return <Skeleton className="h-64 rounded-xl" />;
  if (query.isError || !query.data)
    return (
      <ErrorState
        title="Accessories settings could not be loaded"
        reference="GDM-ACCESSORIES-SETTINGS"
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );
  return <SettingsForm key={query.data.version} settings={query.data} />;
}

function SettingsForm({ settings }: { settings: AccessoriesSettings }) {
  const [limit, setLimit] = useState(String(settings.executive_discount_limit_pct));
  const [dueDays, setDueDays] = useState(String(settings.due_days_before_delivery));
  const [alerts, setAlerts] = useState(settings.reorder_alerts);
  const [checks, setChecks] = useState<string[]>(settings.qc_items);
  const [newCheck, setNewCheck] = useState('');
  const save = useAccessoriesAction(saveAccessoriesSettings, 'Accessories settings saved');
  const limitValue = Number(limit);
  const daysValue = Number(dueDays);
  const cleaned = checks.map((item) => item.trim()).filter(Boolean);
  const valid =
    limit !== '' &&
    limitValue >= 0 &&
    limitValue <= 100 &&
    Number.isInteger(daysValue) &&
    daysValue >= 0 &&
    daysValue <= 30 &&
    cleaned.length >= 1 &&
    cleaned.length <= 15 &&
    new Set(cleaned.map((item) => item.toLowerCase())).size === cleaned.length;
  return (
    <SectionCard
      title="Settings"
      description={
        settings.updated_by_name
          ? `Last changed by ${settings.updated_by_name}, ${dateTime(settings.updated_at)}`
          : 'Defaults for this dealership'
      }
    >
      {settings.can_edit ? (
        <form
          className="space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate({
              version: settings.version,
              settings: {
                executive_discount_limit_pct: limitValue,
                qc_items: cleaned,
                reorder_alerts: alerts,
                due_days_before_delivery: daysValue,
              },
            });
          }}
        >
          <div className="grid gap-4 sm:grid-cols-3">
            <FormDialogField
              label="Executive discount limit (%)"
              required
              hint="Above this off MRP, an Executive's price waits for you."
            >
              <Input
                type="number"
                min={0}
                max={100}
                step="0.5"
                value={limit}
                onChange={(event) => setLimit(event.target.value)}
              />
            </FormDialogField>
            <FormDialogField
              label="Fit by, days before delivery"
              required
              hint="A job is due this many days before the expected delivery."
            >
              <Input
                type="number"
                min={0}
                max={30}
                value={dueDays}
                onChange={(event) => setDueDays(event.target.value)}
              />
            </FormDialogField>
            <label className="flex items-start gap-3 rounded-lg border p-3 text-sm">
              <Switch checked={alerts} onCheckedChange={setAlerts} aria-label="Reorder alerts" />
              <span>
                <span className="block font-medium text-heading">Low-stock alerts</span>
                <span className="block text-xs text-muted-foreground">
                  Each morning, the desk is told about items to reorder.
                </span>
              </span>
            </label>
          </div>
          <div className="space-y-2">
            <p className="text-xs font-medium text-heading">Quality check points</p>
            {checks.map((item, index) => (
              <div key={index} className="flex items-center gap-2">
                <Input
                  value={item}
                  maxLength={120}
                  aria-label={`Check ${index + 1}`}
                  onChange={(event) =>
                    setChecks((current) =>
                      current.map((value, at) => (at === index ? event.target.value : value)),
                    )
                  }
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-8 shrink-0"
                  aria-label={`Remove check ${index + 1}`}
                  disabled={checks.length <= 1}
                  onClick={() =>
                    setChecks((current) => current.filter((_value, at) => at !== index))
                  }
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            ))}
            {checks.length < 15 ? (
              <div className="flex items-center gap-2">
                <Input
                  value={newCheck}
                  maxLength={120}
                  placeholder="Add a check, e.g. Reverse camera shows guide lines"
                  onChange={(event) => setNewCheck(event.target.value)}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={newCheck.trim().length < 3}
                  onClick={() => {
                    setChecks((current) => [...current, newCheck.trim()]);
                    setNewCheck('');
                  }}
                >
                  <Plus className="size-3.5" />
                  Add
                </Button>
              </div>
            ) : null}
          </div>
          <div className="flex justify-end">
            <Button type="submit" disabled={!valid || save.isPending}>
              Save settings
            </Button>
          </div>
        </form>
      ) : (
        <p className="text-sm text-muted-foreground">
          Discount limit {settings.executive_discount_limit_pct}% · jobs due{' '}
          {settings.due_days_before_delivery} days before delivery.
        </p>
      )}
    </SectionCard>
  );
}
