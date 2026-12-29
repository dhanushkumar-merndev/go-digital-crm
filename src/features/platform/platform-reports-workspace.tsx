'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { DateRangeField } from '@/components/shared/date-range-dialog';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { humanizeEnum } from '@/lib/format';
import { plainAction } from '@/lib/plain-action';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import type { PageSpec } from '@/lib/domain';
import {
  fetchPlatformReport,
  platformReportCatalog,
  platformReportKeys,
  reportCsv,
  type PlatformReport,
  type PlatformReportKey,
} from './platform-report-api';

const isoDay = (date: Date) => date.toISOString().slice(0, 10);
const dateTime = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
const isoTimestamp = /^\d{4}-\d{2}-\d{2}T/;

function cellText(value: PlatformReport['rows'][number][string], key?: string) {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'number') return value.toLocaleString('en-IN');
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  // Statuses come as codes: UNDER_REVIEW reads as "Under review".
  if (key?.includes('status') && /^[A-Z_]+$/.test(value)) return humanizeEnum(value);
  if (key === 'action' || key === 'event') return plainAction(value);
  return isoTimestamp.test(value) ? dateTime.format(new Date(value)) : value;
}

function download(report: PlatformReport) {
  const url = URL.createObjectURL(
    new Blob([reportCsv(report)], { type: 'text/csv;charset=utf-8' }),
  );
  const link = document.createElement('a');
  link.href = url;
  link.download = `platform-${report.report}-${report.from}-to-${report.to}.csv`;
  link.click();
  URL.revokeObjectURL(url);
}

function chartData(report: PlatformReport) {
  if (!report.chart) return null;
  const { label, value, secondary } = report.chart;
  const rows = report.rows.map((row) => ({
    name: String(row[label] ?? '—'),
    value: Number(row[value] ?? 0),
    ...(secondary ? { secondary: Number(row[secondary] ?? 0) } : {}),
  }));
  // Bars compare the biggest twelve; lines keep every day in order.
  return report.chart.kind === 'bar'
    ? [...rows].sort((a, b) => b.value - a.value).slice(0, 12)
    : rows;
}

/**
 * Super Admin reports (§54.10 §60): ten platform reports, each a complete aggregate across
 * dealerships returned by `get_platform_report` and downloaded whole as CSV.
 */
export function PlatformReportsWorkspace({ spec }: { spec: PageSpec }) {
  const [report, setReport] = useState<PlatformReportKey>('tenant_usage');
  const [today] = useState(() => new Date());
  const [from, setFrom] = useState(() => isoDay(new Date(today.getTime() - 29 * 86_400_000)));
  const [to, setTo] = useState(() => isoDay(today));
  const validRange = Boolean(from && to && from <= to);
  const query = useQuery({
    queryKey: ['platform-report', report, from, to],
    queryFn: ({ signal }) => fetchPlatformReport({ report, from, to, signal }),
    enabled: validRange,
    placeholderData: keepPreviousData,
  });
  const meta = platformReportCatalog[report];
  const data = query.data?.report === report ? query.data : undefined;
  const series = data ? chartData(data) : null;

  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="Reports across every dealership. Totals only; no customer details."
      />
      <Card className="shadow-none">
        <CardContent className="grid gap-3 p-4 md:grid-cols-[minmax(0,2fr)_minmax(240px,1fr)_auto] md:items-end">
          <label className="grid gap-1.5 text-xs text-muted-foreground">
            Report
            <Select value={report} onValueChange={(value) => setReport(value as PlatformReportKey)}>
              <SelectTrigger aria-label="Report">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {platformReportKeys.map((key) => (
                  <SelectItem key={key} value={key}>
                    {platformReportCatalog[key].label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
          <div className="grid gap-1.5">
            <span className="text-xs text-muted-foreground">Report period</span>
            <DateRangeField
              value={{ from, to }}
              pastOnly
              clearable={false}
              disabled={!meta.usesRange}
              title="Report period"
              description="Every number and row in this report covers these dates (IST)."
              onApply={(range) => {
                setFrom(range.from);
                setTo(range.to);
              }}
            />
          </div>
          <Button disabled={!data || !data.rows.length} onClick={() => data && download(data)}>
            <Download className="size-4" /> Download CSV
          </Button>
          <p className="text-xs text-muted-foreground md:col-span-3">
            {meta.description}
            {!validRange ? ' Choose a start date on or before the end date.' : ''}
          </p>
        </CardContent>
      </Card>
      {query.isError ? (
        <ErrorState
          title="This report could not be built"
          description="Choose two years or less and try again."
          onRetry={() => void query.refetch()}
        />
      ) : !data ? (
        <Skeleton className="h-96" />
      ) : (
        <>
          {series && series.length ? (
            <SectionCard
              title={meta.label}
              description={
                meta.usesRange ? `${data.from} to ${data.to}` : 'Snapshot at the time of the report'
              }
            >
              <EChart
                kind={data.chart?.kind ?? 'bar'}
                data={series}
                seriesNames={[
                  data.columns.find((column) => column.key === data.chart?.value)?.label ?? 'Value',
                  data.columns.find((column) => column.key === data.chart?.secondary)?.label ?? '',
                ]}
              />
            </SectionCard>
          ) : null}
          <SectionCard
            title={`${meta.label} · ${data.rows.length.toLocaleString('en-IN')} rows`}
            description={`Generated ${dateTime.format(new Date(data.generated_at))}`}
            flush
          >
            {data.rows.length ? (
              <div className={query.isFetching ? 'overflow-x-auto opacity-65' : 'overflow-x-auto'}>
                <Table>
                  <TableHeader>
                    <TableRow>
                      {data.columns.map((column) => (
                        <TableHead key={column.key}>{column.label}</TableHead>
                      ))}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.rows.map((row, index) => (
                      <TableRow key={index}>
                        {data.columns.map((column) => (
                          <TableCell
                            key={column.key}
                            className={
                              typeof row[column.key] === 'number' ? 'tabular-nums' : undefined
                            }
                          >
                            {cellText(row[column.key], column.key)}
                          </TableCell>
                        ))}
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            ) : (
              <EmptyState bare title="Nothing in this range" />
            )}
          </SectionCard>
        </>
      )}
    </PageShell>
  );
}
