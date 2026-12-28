'use client';

import {
  ClipboardList,
  Gauge,
  Hourglass,
  ListChecks,
  TriangleAlert,
  UserRoundX,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { PageShell } from '@/components/shared/page-header';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import type { PageSpec } from '@/lib/domain';
import { formatNumber, humanizeEnum } from '@/lib/format';
import {
  useOwnerOperations,
  useOwnerOverview,
  useOwnerRealtime,
  type OwnerOperations,
  type OwnerOverview,
} from './owner-api';
import {
  cardGrid,
  changeOf,
  ChartCard,
  OwnerBody,
  ownerColors,
  OwnerPageHeader,
  OwnerRecordsProvider,
  periodText,
  TrendCard,
  useOpenRecords,
} from './owner-parts';
import { useOwnerView } from './owner-view-store';

type Department = OwnerOperations['departments'][number];
const departmentNames: Record<string, string> = {
  RTO: 'RTO',
  CUSTOMER_CARE: 'Customer Relationship',
};
const departmentName = (key: string) => departmentNames[key] ?? humanizeEnum(key);
/** The steps in words an owner uses, not the department's own codes. */
const stepNames: Record<string, string> = {
  DOCUMENTS_PENDING: 'Collecting papers',
  APPLICATION_SUBMITTED: 'Sent to bank',
  UNDER_REVIEW: 'Bank is checking',
  QUERY_RAISED: 'Question to answer',
  APPROVED: 'Loan approved',
  DO_RECEIVED: 'Delivery order received',
  QUOTE_PENDING: 'Quotes to get',
  QUOTE_SHARED: 'Quote with customer',
  CUSTOMER_ACCEPTED: 'Customer said yes',
  PROPOSAL_SUBMITTED: 'Policy being made',
  DOCUMENTS: 'Collecting papers',
  SUBMITTED: 'Applied, number awaited',
  TEMPORARY: 'Temporary number',
  REGISTERED: 'Plate or RC left',
  REQUESTED: 'To inspect',
  INSPECTION_SCHEDULED: 'Inspection booked',
  EVALUATED: 'Price decided',
  OFFERED: 'Offer with customer',
  ACCEPTED: 'To collect the car',
  PICKED_UP: 'RC to transfer',
  OPEN: 'Waiting to start',
  QC: 'Quality check',
  WAITING: 'Waiting for a car',
  PREPARING: 'Being prepared',
  READY: 'Ready to give',
};
const stepName = (stage: string) => stepNames[stage] ?? humanizeEnum(stage);

export function OwnerOperationsPage({ spec }: { spec: PageSpec }) {
  return (
    <OwnerRecordsProvider>
      <Operations spec={spec} />
    </OwnerRecordsProvider>
  );
}

function Operations({ spec }: { spec: PageSpec }) {
  const view = useOwnerView();
  const overview = useOwnerOverview(view.range, view.branchId);
  const operations = useOwnerOperations(view.range, view.branchId);
  useOwnerRealtime();
  return (
    <PageShell>
      <OwnerPageHeader
        spec={spec}
        description="Every department: how much waits, where it waits, and how fast it moves."
        branches={overview.data?.branches ?? []}
      />
      <OwnerBody query={operations} what="Operations" reference="GDM-OWNER-OPERATIONS">
        {(data) => <Body data={data} overview={overview.data} />}
      </OwnerBody>
    </PageShell>
  );
}

function Body({ data, overview }: { data: OwnerOperations; overview: OwnerOverview | undefined }) {
  // Opens on the department with most work past its date.
  const [picked, setPicked] = useState<string | null>(null);
  const worst = [...data.departments].sort((a, b) => b.late - a.late)[0]!;
  const department = data.departments.find((row) => row.key === picked) ?? worst;
  return (
    <>
      <Numbers data={data} overview={overview} />
      <div className="grid gap-4 xl:grid-cols-2">
        <Load data={data} onPick={setPicked} />
        <Steps department={department} all={data.departments} onPick={setPicked} />
      </div>
      <div className="grid gap-4 xl:grid-cols-3">
        <InAndOut data={data} />
        <Speed data={data} overview={overview} />
        <ByShowroom data={data} />
      </div>
    </>
  );
}

function Numbers({
  data,
  overview,
}: {
  data: OwnerOperations;
  overview: OwnerOverview | undefined;
}) {
  const open = useOpenRecords();
  const sum = (key: 'open' | 'late' | 'not_taken' | 'finished' | 'finished_before') =>
    data.departments.reduce((total, row) => total + row[key], 0);
  const slowest = data.departments
    .flatMap((row) => row.stages.map((step) => ({ department: row.key, ...step })))
    .filter((step) => step.count >= 3 && step.days !== null)
    .sort((a, b) => b.days! - a.days!)[0];
  const busiest = [...data.departments].sort((a, b) => b.open - a.open)[0];
  return (
    <div className={cardGrid}>
      <TrendCard
        label="Work waiting"
        icon={ClipboardList}
        value={formatNumber(sum('open'))}
        note="open in all departments"
        onOpen={() => open({ kind: 'operations', title: 'Work waiting' })}
      />
      <TrendCard
        label="Past its date"
        icon={TriangleAlert}
        tone="rose"
        value={formatNumber(sum('late'))}
        note="should have moved already"
        onOpen={() => open({ kind: 'operations', title: 'Past its date', value: 'late' })}
      />
      <TrendCard
        label="Nobody has taken it"
        icon={UserRoundX}
        tone="amber"
        value={formatNumber(sum('not_taken'))}
        note="no person on the case"
        onOpen={() => open({ kind: 'operations', title: 'Nobody has taken it', value: 'free' })}
      />
      <TrendCard
        label="Finished"
        icon={ListChecks}
        tone="emerald"
        value={formatNumber(sum('finished'))}
        change={changeOf(sum('finished'), sum('finished_before'))}
        against={overview ? `vs ${periodText(overview.periods.previous)}` : undefined}
        note="in this period"
      />
      <TrendCard
        label="Slowest step"
        icon={Hourglass}
        tone="orange"
        value={slowest ? `${formatNumber(Math.round(slowest.days!))} days` : '—'}
        note={
          slowest
            ? `${departmentName(slowest.department)}: ${stepName(slowest.stage)}`
            : 'nothing is waiting'
        }
        onOpen={
          slowest
            ? () =>
                open({
                  kind: 'operations',
                  title: `${departmentName(slowest.department)}: ${stepName(slowest.stage)}`,
                  value: `${slowest.department}:${slowest.stage}`,
                })
            : undefined
        }
      />
      <TrendCard
        label="Most work"
        icon={Gauge}
        tone="violet"
        value={busiest?.open ? formatNumber(busiest.open) : '—'}
        note={busiest?.open ? departmentName(busiest.key) : 'every desk is clear'}
      />
    </div>
  );
}

const loadColors = [ownerColors.main, ownerColors.act];
function Load({ data, onPick }: { data: OwnerOperations; onPick: (key: string) => void }) {
  const chart = useMemo(() => {
    const rows = [...data.departments].sort((a, b) => b.open - a.open);
    return {
      rows,
      data: rows.map((row) => ({ name: departmentName(row.key), value: 0 })),
      series: [
        { name: 'In time', values: rows.map((row) => row.open - row.late) },
        { name: 'Past its date', values: rows.map((row) => row.late) },
      ],
    };
  }, [data.departments]);
  return (
    <ChartCard
      title="Work waiting in each department"
      description="Press a bar to see its steps"
      empty={!chart.rows.some((row) => row.open)}
      emptyText="Every department is clear"
    >
      <EChart
        kind="bar"
        horizontal
        stacked
        data={chart.data}
        series={chart.series}
        colors={loadColors}
        className="h-[310px]"
        onSelectIndex={(index) => {
          const row = chart.rows[index];
          if (row) onPick(row.key);
        }}
      />
    </ChartCard>
  );
}

const stepsName: [string] = ['Cases'];
function Steps({
  department,
  all,
  onPick,
}: {
  department: Department;
  all: Department[];
  onPick: (key: string) => void;
}) {
  const open = useOpenRecords();
  const rows = useMemo(
    () =>
      department.stages.map((step) => ({
        name: `${stepName(step.stage)} · ${step.days === null ? '—' : `${Math.round(step.days)} d`}`,
        value: step.count,
        color:
          step.late * 2 > step.count
            ? ownerColors.act
            : step.late
              ? ownerColors.watch
              : ownerColors.good,
      })),
    [department.stages],
  );
  return (
    <ChartCard
      title={`Where ${departmentName(department.key)} waits`}
      description="Average days beside each step. Red: more than half are past their date."
      empty={!rows.length}
      emptyText="Nothing is waiting here"
      action={
        <Select value={department.key} onValueChange={onPick}>
          <SelectTrigger className="h-8 w-44 text-xs" aria-label="Department">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {all.map((row) => (
              <SelectItem key={row.key} value={row.key}>
                {departmentName(row.key)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      }
    >
      <EChart
        kind="bar"
        horizontal
        data={rows}
        seriesNames={stepsName}
        className="h-[310px]"
        onSelectIndex={(index) => {
          const step = department.stages[index];
          if (step)
            open({
              kind: 'operations',
              title: `${departmentName(department.key)}: ${stepName(step.stage)}`,
              value: `${department.key}:${step.stage}`,
            });
        }}
      />
    </ChartCard>
  );
}

const flowNames: [string, string] = ['Finished', 'New'];
function InAndOut({ data }: { data: OwnerOperations }) {
  const rows = useMemo(
    () =>
      data.departments.map((row) => ({
        name: departmentName(row.key),
        value: row.finished,
        secondary: row.opened,
      })),
    [data.departments],
  );
  return (
    <ChartCard
      title="New work against finished"
      description="More new than finished means the pile grows"
      empty={!rows.some((row) => row.value || row.secondary)}
    >
      <EChart kind="bar" horizontal data={rows} seriesNames={flowNames} className="h-[320px]" />
    </ChartCard>
  );
}

function Speed({ data, overview }: { data: OwnerOperations; overview: OwnerOverview | undefined }) {
  const now = overview ? periodText(overview.periods.current) : 'Now';
  const before = overview ? periodText(overview.periods.previous) : 'Before';
  const names = useMemo<[string, string]>(() => [now, before], [now, before]);
  const rows = useMemo(
    () =>
      data.departments
        .filter((row) => row.days !== null)
        .map((row) => ({
          name: departmentName(row.key),
          value: row.days!,
          secondary: row.days_before ?? 0,
        })),
    [data.departments],
  );
  return (
    <ChartCard
      title="Days to finish one case"
      description="The middle case; shorter is better"
      empty={!rows.length}
      emptyText="Nothing was finished in this period"
    >
      <EChart kind="bar" horizontal data={rows} seriesNames={names} className="h-[320px]" />
    </ChartCard>
  );
}

function ByShowroom({ data }: { data: OwnerOperations }) {
  const chart = useMemo(
    () => ({
      data: data.branches.map((row) => ({ name: row.name, value: 0 })),
      series: [
        { name: 'In time', values: data.branches.map((row) => row.open - row.late) },
        { name: 'Past its date', values: data.branches.map((row) => row.late) },
      ],
    }),
    [data.branches],
  );
  return (
    <ChartCard
      title="Work waiting by showroom"
      empty={!data.branches.length}
      emptyText="Every showroom is clear"
    >
      <EChart
        kind="bar"
        horizontal
        stacked
        data={chart.data}
        series={chart.series}
        colors={loadColors}
        className="h-[320px]"
      />
    </ChartCard>
  );
}
