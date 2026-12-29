'use client';

import { formatCompactCurrency } from '@/lib/format';
import { ErrorState } from '@/components/shared/page-states';
import type { PageSpec } from '@/lib/domain';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  BadgeCheck,
  CalendarDays,
  CarFront,
  ChartNoAxesCombined,
  Target,
  Trophy,
} from 'lucide-react';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { BranchPicker } from '@/components/shared/branch-picker';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { ShowroomTargetSkeleton } from '@/components/skeletons';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import type { Metric } from '@/lib/domain';
import { fetchShowroomTarget } from './showroom-target-api';

function currentMonth() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
  })
    .format(new Date())
    .slice(0, 7);
}

function percent(value: number, target: number) {
  return target > 0 ? (value / target) * 100 : null;
}

export function ShowroomTargetWorkspace({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const queryScope = workspaceQueryScope(session);
  const [month, setMonth] = useState(currentMonth);
  // Null opens on the server's default: the caller's first branch by name.
  const [branchId, setBranchId] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ['showroom-target', ...queryScope, branchId, month],
    queryFn: ({ signal }) => fetchShowroomTarget(month, branchId, signal),
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });
  if (query.isPending) return <ShowroomTargetSkeleton />;
  if (query.isError || !query.data)
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          title="Showroom target data is unavailable"
          description="This page needs a showroom and the Sales Manager role. Ask your Client Admin."
          onRetry={() => void query.refetch()}
        />
      </PageShell>
    );

  const data = query.data;
  const salesAchievement = percent(data.kpis.sales_value, data.kpis.sales_target);
  const bookingAchievement = percent(data.kpis.bookings, data.kpis.booking_target);
  const driveAchievement = percent(data.kpis.test_drives, data.kpis.drive_target);
  const metrics: Metric[] = [
    {
      label: 'Monthly sales target',
      value: data.kpis.sales_target
        ? formatCompactCurrency(data.kpis.sales_target)
        : 'Not configured',
      helper: data.kpis.sales_target ? 'Branch revenue target' : 'Set a branch revenue target',
      icon: Target,
      tone: 'bg-blue-50 text-blue-600',
    },
    {
      label: 'Achieved sales',
      value: formatCompactCurrency(data.kpis.sales_value),
      helper:
        salesAchievement === null
          ? 'No sales target configured'
          : `${salesAchievement.toFixed(1)}% of target`,
      icon: ChartNoAxesCombined,
      tone: 'bg-emerald-50 text-emerald-600',
    },
    {
      label: 'Booking target',
      value: data.kpis.booking_target
        ? data.kpis.booking_target.toLocaleString('en-IN')
        : 'Not configured',
      helper: `${data.kpis.bookings.toLocaleString('en-IN')} booked · ${
        data.kpis.planned ? 'planned by your Client Admin' : 'sum of your teams'
      }`,
      icon: CalendarDays,
      tone: 'bg-orange-50 text-orange-600',
    },
    {
      label: 'Retail target',
      value: data.kpis.retail_target
        ? data.kpis.retail_target.toLocaleString('en-IN')
        : 'Not configured',
      helper: `${(data.kpis.retailed ?? 0).toLocaleString('en-IN')} paid in full this month`,
      icon: BadgeCheck,
      tone: 'bg-teal-50 text-teal-600',
    },
    {
      label: 'Test-drive target',
      value: data.kpis.drive_target
        ? data.kpis.drive_target.toLocaleString('en-IN')
        : 'Not configured',
      helper: `${data.kpis.test_drives.toLocaleString('en-IN')} test drives done this month`,
      icon: CarFront,
      tone: 'bg-violet-50 text-violet-600',
    },
  ];
  const best = data.consultants[0];
  const atRisk = data.consultants
    .filter(
      (consultant) =>
        consultant.booking_target > 0 && consultant.bookings < consultant.booking_target,
    )
    .sort(
      (left, right) => left.bookings / left.booking_target - right.bookings / right.booking_target,
    )
    .slice(0, 4);

  return (
    <div className="mx-auto w-full space-y-5">
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description={`${data.branch.name}: booked sales against the targets for the month.`}
        actions={
          <>
            <BranchPicker branches={data.branches} value={data.branch.id} onChange={setBranchId} />
            <Input
              aria-label="Target month"
              className="w-44"
              max="2030-12"
              min="2025-01"
              type="month"
              value={month}
              onChange={(event) => setMonth(event.target.value || currentMonth())}
            />
          </>
        }
      />

      <KpiGrid metrics={metrics} />

      <div className="grid gap-4 xl:grid-cols-2">
        <Card className="shadow-none">
          <CardHeader>
            <CardTitle className="text-base">Sales value vs pacing target</CardTitle>
          </CardHeader>
          <CardContent>
            <EChart
              kind="bar"
              data={data.daily.map((day) => ({
                name: day.day,
                value: day.sales_value,
                secondary: day.target_to_date,
              }))}
              seriesNames={['Booked sales', 'Pacing target']}
            />
          </CardContent>
        </Card>
        <Card className="shadow-none">
          <CardHeader>
            <CardTitle className="text-base">
              {salesAchievement === null ? 'Booked sales so far' : 'Achievement progression'}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <EChart
              kind="line"
              money={salesAchievement === null}
              data={data.daily.map((day, index) => {
                const cumulative = data.daily
                  .slice(0, index + 1)
                  .reduce((total, item) => total + item.sales_value, 0);
                return {
                  name: day.day,
                  value:
                    salesAchievement === null
                      ? cumulative
                      : (percent(cumulative, data.kpis.sales_target) ?? 0),
                  secondary:
                    salesAchievement === null
                      ? undefined
                      : (percent(day.target_to_date, data.kpis.sales_target) ?? 0),
                };
              })}
              seriesNames={salesAchievement === null ? ['Booked sales'] : ['Actual %', 'Pacing %']}
            />
            <p className="mt-2 text-xs text-muted-foreground">
              {salesAchievement === null
                ? 'Added up day by day. With a rupee target from your Client Admin this shows percent of target.'
                : 'Pacing is distributed evenly across the selected month; it is not a forecast.'}
            </p>
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4 xl:grid-cols-[.85fr_1.15fr]">
        <Card className="overflow-hidden shadow-none">
          <CardHeader>
            <CardTitle className="text-base">Model-wise booked sales</CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Model</TableHead>
                  <TableHead>Bookings</TableHead>
                  <TableHead className="text-right">Sales value</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.models.map((model) => (
                  <TableRow key={model.model}>
                    <TableCell className="font-medium">{model.model}</TableCell>
                    <TableCell>{model.bookings}</TableCell>
                    <TableCell className="text-right font-medium">
                      {formatCompactCurrency(model.sales_value)}
                    </TableCell>
                  </TableRow>
                ))}
                {!data.models.length && (
                  <TableRow>
                    <TableCell
                      colSpan={3}
                      className="py-10 text-center text-sm text-muted-foreground"
                    >
                      No booked sales in this month.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
        <Card className="overflow-hidden shadow-none">
          <CardHeader>
            <CardTitle className="text-base">Consultant-wise target progress</CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Consultant</TableHead>
                  <TableHead>Booking target</TableHead>
                  <TableHead>Bookings</TableHead>
                  <TableHead>Progress</TableHead>
                  <TableHead>Booking value</TableHead>
                  <TableHead>Test drives</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.consultants.map((consultant) => {
                  const achievement = percent(consultant.bookings, consultant.booking_target);
                  return (
                    <TableRow key={consultant.user_id}>
                      <TableCell className="font-medium">{consultant.full_name}</TableCell>
                      <TableCell>{consultant.booking_target || '—'}</TableCell>
                      <TableCell>{consultant.bookings}</TableCell>
                      <TableCell>
                        <Badge
                          variant={
                            achievement !== null && achievement >= 100 ? 'success' : 'outline'
                          }
                        >
                          {achievement === null ? 'Target not set' : `${achievement.toFixed(0)}%`}
                        </Badge>
                      </TableCell>
                      <TableCell className="tabular-nums">
                        {formatCompactCurrency(consultant.sales_value)}
                      </TableCell>
                      <TableCell>{consultant.test_drives}</TableCell>
                    </TableRow>
                  );
                })}
                {!data.consultants.length && (
                  <TableRow>
                    <TableCell
                      colSpan={6}
                      className="py-10 text-center text-sm text-muted-foreground"
                    >
                      No active consultants in this showroom.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </div>

      <div className="grid items-stretch gap-4 xl:grid-cols-3">
        <Card className="flex h-full flex-col border-slate-200/90 shadow-none">
          <CardHeader>
            <CardTitle className="text-base">Best performing consultant</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-1 flex-col justify-between">
            {best ? (
              <>
                <div className="flex items-center gap-3">
                  <span className="grid size-10 place-items-center rounded-full bg-emerald-50 text-emerald-600">
                    <Trophy className="size-5" />
                  </span>
                  <div>
                    <p className="font-semibold">{best.full_name}</p>
                    <p className="text-sm text-muted-foreground">
                      {formatCompactCurrency(best.sales_value)} booked sales
                    </p>
                  </div>
                </div>
                <p className="mt-4 text-sm text-muted-foreground">
                  {best.booking_target
                    ? `${best.bookings} of ${best.booking_target} bookings`
                    : `${best.bookings} bookings, no target set yet.`}
                </p>
              </>
            ) : (
              <p className="text-sm text-muted-foreground">
                No consultant activity in this period.
              </p>
            )}
          </CardContent>
        </Card>
        <Card className="flex h-full flex-col border-slate-200/90 shadow-none">
          <CardHeader>
            <CardTitle className="text-base">Target at risk</CardTitle>
          </CardHeader>
          <CardContent className="flex-1 space-y-3">
            {atRisk.length ? (
              atRisk.map((consultant) => (
                <div
                  className="flex items-center justify-between gap-2 text-sm"
                  key={consultant.user_id}
                >
                  <span className="font-medium">{consultant.full_name}</span>
                  <span className="text-destructive">
                    {consultant.booking_target - consultant.bookings} bookings to go
                  </span>
                </div>
              ))
            ) : (
              <p className="text-sm text-muted-foreground">
                No consultant with a booking target is short of it.
              </p>
            )}
          </CardContent>
        </Card>
        <Card className="flex h-full flex-col border-slate-200/90 shadow-none">
          <CardHeader>
            <CardTitle className="text-base">Month position</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-1 flex-col justify-between">
            <p className="text-3xl font-bold">
              {salesAchievement !== null
                ? `${salesAchievement.toFixed(1)}%`
                : bookingAchievement !== null
                  ? `${bookingAchievement.toFixed(1)}%`
                  : '—'}
            </p>
            <p className="mt-1 text-sm text-muted-foreground">
              {salesAchievement === null
                ? bookingAchievement === null
                  ? 'Set targets for your consultants below; the showroom target is their sum.'
                  : `${Math.max(data.kpis.booking_target - data.kpis.bookings, 0)} bookings remaining to the showroom target.`
                : `${formatCompactCurrency(Math.max(data.kpis.sales_target - data.kpis.sales_value, 0))} remaining to branch target.`}
            </p>
            <div className="mt-4 flex gap-2 text-xs">
              <Badge
                variant={
                  bookingAchievement !== null && bookingAchievement >= 100 ? 'success' : 'outline'
                }
              >
                Bookings {bookingAchievement === null ? '—' : `${bookingAchievement.toFixed(0)}%`}
              </Badge>
              <Badge
                variant={
                  driveAchievement !== null && driveAchievement >= 100 ? 'success' : 'outline'
                }
              >
                Drives {driveAchievement === null ? '—' : `${driveAchievement.toFixed(0)}%`}
              </Badge>
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
