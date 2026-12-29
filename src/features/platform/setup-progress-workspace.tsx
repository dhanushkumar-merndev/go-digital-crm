'use client';

import { Building2, CircleCheck, Hourglass, Search, Timer } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { TablePagination } from '@/components/shared/table-pagination';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { PageSpec } from '@/lib/domain';
import { formatDate, formatNumber } from '@/lib/format';
import { cn } from '@/lib/utils';
import { setupStepKeys, setupSteps, useSetupProgress, type SetupStep } from './platform-desk-api';
import { PlatformBody } from './platform-page-parts';

/** `/super-admin/setup-progress`: how far every dealership is, and where it is stuck. */
export function SetupProgressWorkspace({ spec }: { spec: PageSpec }) {
  const [text, setText] = useState('');
  const [step, setStep] = useState<SetupStep | null>(null);
  const [finished, setFinished] = useState(false);
  const [page, setPage] = useState(1);
  const search = useDebouncedValue(text.trim(), 300);
  const query = useSetupProgress(search, step, finished, page);
  const pick = (next: SetupStep | null) => {
    setStep(next);
    setFinished(false);
    setPage(1);
  };
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="How far each dealership is, from the first sign-in to the first booking."
      />
      <PlatformBody query={query} what="Setup Progress" reference="GDM-PLATFORM-SETUP">
        {(data) => (
          <>
            <KpiGrid
              metrics={[
                {
                  label: 'Dealerships',
                  value: formatNumber(data.dealerships),
                  helper: 'Suspended ones are left out',
                  icon: Building2,
                  tone: 'blue',
                },
                {
                  label: 'Fully set up',
                  value: formatNumber(data.finished),
                  helper: 'All 8 steps done',
                  icon: CircleCheck,
                  tone: 'emerald',
                },
                {
                  label: 'Stuck for over 2 weeks',
                  value: formatNumber(data.long_stuck),
                  helper: 'Joined 14 days ago or more',
                  icon: Hourglass,
                  tone: 'rose',
                },
                {
                  label: 'Usual wait for the first lead',
                  value:
                    data.days_to_first_lead === null
                      ? 'Not known'
                      : `${formatNumber(Math.round(data.days_to_first_lead))} days`,
                  helper: 'From joining to the first lead',
                  icon: Timer,
                  tone: 'amber',
                },
              ]}
            />
            <div className="grid gap-4 xl:grid-cols-2">
              <SectionCard title="Steps done" description="How many dealerships did each step.">
                <EChart
                  kind="bar"
                  horizontal
                  className="h-72"
                  seriesNames={['Dealerships']}
                  data={data.steps.map((row) => ({
                    name: setupSteps[row.key],
                    value: row.done,
                    color: '#10b981',
                  }))}
                />
              </SectionCard>
              <SectionCard
                title="Where they are stuck"
                description="The first step still missing. Press a bar to see who."
              >
                <EChart
                  kind="bar"
                  horizontal
                  className="h-72"
                  seriesNames={['Stuck here']}
                  data={data.steps.map((row) => ({
                    name: setupSteps[row.key],
                    value: row.stuck,
                    color: step === row.key ? '#2563eb' : '#f59e0b',
                  }))}
                  onSelectIndex={(index) => {
                    const key = data.steps[index]?.key;
                    if (key) pick(step === key ? null : key);
                  }}
                />
              </SectionCard>
            </div>
            <SectionCard title={finished ? 'Fully set up' : 'Still setting up'} flush>
              <div className="flex flex-wrap items-center gap-3 px-4 pt-3">
                <UnderlineTabs
                  className="min-w-0 flex-1"
                  ariaLabel="Setup"
                  value={finished ? 'done' : 'open'}
                  onValueChange={(value) => {
                    setFinished(value === 'done');
                    setStep(null);
                    setPage(1);
                  }}
                  tabs={[
                    {
                      value: 'open',
                      label: 'Still setting up',
                      count: data.dealerships - data.finished,
                    },
                    { value: 'done', label: 'Fully set up', count: data.finished },
                  ]}
                />
                {finished ? null : (
                  <Select
                    value={step ?? 'ALL'}
                    onValueChange={(value) => pick(value === 'ALL' ? null : (value as SetupStep))}
                  >
                    <SelectTrigger className="w-52" aria-label="Stuck at">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="ALL">Stuck anywhere</SelectItem>
                      {setupStepKeys.map((key) => (
                        <SelectItem key={key} value={key}>
                          {setupSteps[key]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
                <div className="relative w-full sm:w-60">
                  <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    className="pl-9"
                    placeholder="Search dealership"
                    maxLength={120}
                    value={text}
                    onChange={(event) => {
                      setText(event.target.value);
                      setPage(1);
                    }}
                  />
                </div>
              </div>
              {data.rows.length ? (
                <>
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Dealership</TableHead>
                          <TableHead>Progress</TableHead>
                          <TableHead>Next step</TableHead>
                          <TableHead>Joined</TableHead>
                          <TableHead>Last sign-in</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {data.rows.map((row) => (
                          <TableRow key={row.organization_id}>
                            <TableCell>
                              <Link
                                className="font-medium text-blue-700 hover:underline"
                                href={`/super-admin/dealerships/${row.organization_id}`}
                              >
                                {row.name}
                              </Link>
                              <p className="text-xs text-muted-foreground">
                                {row.plan_name ?? 'No plan'}
                              </p>
                            </TableCell>
                            <TableCell>
                              <div className="flex items-center gap-2">
                                <span className="flex gap-1">
                                  {setupStepKeys.map((key) => (
                                    <span
                                      key={key}
                                      title={`${setupSteps[key]}: ${row.done.includes(key) ? 'done' : 'not yet'}`}
                                      className={cn(
                                        'h-2 w-5 rounded-full',
                                        row.done.includes(key) ? 'bg-emerald-500' : 'bg-slate-200',
                                      )}
                                    />
                                  ))}
                                </span>
                                <span className="text-xs tabular-nums text-muted-foreground">
                                  {row.done.length} of {setupStepKeys.length}
                                </span>
                              </div>
                            </TableCell>
                            <TableCell>
                              {row.stuck ? (
                                <Badge variant="warning">{setupSteps[row.stuck]}</Badge>
                              ) : (
                                <Badge variant="success">All done</Badge>
                              )}
                            </TableCell>
                            <TableCell>{formatDate(row.created_at)}</TableCell>
                            <TableCell>
                              {row.last_sign_in_at ? formatDate(row.last_sign_in_at) : 'Never'}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                  <TablePagination
                    page={page}
                    pageSize={25}
                    total={data.total}
                    onPageChange={setPage}
                  />
                </>
              ) : (
                <EmptyState bare title="No dealership here" />
              )}
            </SectionCard>
          </>
        )}
      </PlatformBody>
    </PageShell>
  );
}
