'use client';

import {
  flexRender,
  getCoreRowModel,
  getPaginationRowModel,
  useReactTable,
  type ColumnDef,
} from '@tanstack/react-table';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useMemo } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { useChartHover, useChartTableScroll } from '@/components/charts/use-chart-hover';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import type { SalesPerformance, TelecallerPerformance } from './sales-consultant-performance-api';

const pageSize = 25;

export type ActivityMeasure<Day> = {
  key: Exclude<keyof Day, 'name'> & string;
  label: string;
  color: string;
};

const telecallerMeasures: ActivityMeasure<TelecallerPerformance['daily'][number]>[] = [
  { key: 'calls', label: 'Calls', color: '#2563eb' },
  { key: 'connected', label: 'Connected calls', color: '#10b981' },
  { key: 'followups_completed', label: 'Follow-ups completed', color: '#f59e0b' },
  { key: 'transferred', label: 'Leads transferred', color: '#8b5cf6' },
];

const salesMeasures: ActivityMeasure<SalesPerformance['daily'][number]>[] = [
  { key: 'calls', label: 'Calls', color: '#2563eb' },
  { key: 'connected', label: 'Connected calls', color: '#10b981' },
  { key: 'appointments', label: 'Appointments', color: '#f59e0b' },
  { key: 'test_drives', label: 'Test drives', color: '#8b5cf6' },
];

export function TelecallerActivityChart({ rows }: { rows: TelecallerPerformance['daily'] }) {
  return (
    <DailyActivityChart
      rows={rows}
      measures={telecallerMeasures}
      description="Calls, completed follow-ups and Sales handoffs. Hover a date to highlight its daily breakdown."
    />
  );
}

export function SalesActivityChart({ rows }: { rows: SalesPerformance['daily'] }) {
  return (
    <DailyActivityChart
      rows={rows}
      measures={salesMeasures}
      description="Calls, appointments and test drives. Hover a date to highlight its daily breakdown."
    />
  );
}

/**
 * One chart and its day-by-day table, for any role's daily aggregates. Uses
 * the rows already loaded; hovering never changes a server query.
 */
function DailyActivityChart<Day extends { name: string }>({
  rows,
  measures,
  description,
}: {
  rows: Day[];
  measures: ActivityMeasure<Day>[];
  description: string;
}) {
  const colors = useMemo(() => measures.map((measure) => measure.color), [measures]);
  const valueOf = (day: Day, key: ActivityMeasure<Day>['key']) => Number(day[key] ?? 0);
  // A short read of the period before the detail: how many days had any
  // activity, the busiest one by the first measure, and its daily average.
  const lead = measures[0];
  const activeDays = rows.filter((day) =>
    measures.some((measure) => valueOf(day, measure.key) > 0),
  ).length;
  const busiest = lead
    ? rows.reduce<Day | null>(
        (best, day) => (!best || valueOf(day, lead.key) > valueOf(best, lead.key) ? day : best),
        null,
      )
    : null;
  const leadTotal = lead ? rows.reduce((sum, day) => sum + valueOf(day, lead.key), 0) : 0;
  const { hoveredIndex, setHoveredIndex } = useChartHover();
  const { containerRef, activeRowRef } = useChartTableScroll(hoveredIndex);
  const data = useMemo(() => rows.map((day) => ({ name: day.name, value: 0 })), [rows]);
  const series = useMemo(
    () =>
      measures.map((measure) => ({
        name: measure.label,
        values: rows.map((day) => Number(day[measure.key] ?? 0)),
      })),
    [rows, measures],
  );
  const columns = useMemo<ColumnDef<Day>[]>(
    () => [
      { accessorKey: 'name', header: 'Date' },
      ...measures.map((measure) => ({
        accessorKey: measure.key,
        header: measure.label,
        cell: ({ getValue }: { getValue: () => unknown }) =>
          Number(getValue()).toLocaleString('en-IN'),
      })),
    ],
    [measures],
  );
  // These are already-loaded daily aggregates, not a client-paginated lead dataset.
  const table = useReactTable({
    data: rows,
    columns,
    getCoreRowModel: getCoreRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    initialState: { pagination: { pageSize } },
  });

  const page = table.getState().pagination.pageIndex;
  return (
    <Card className="min-w-0 overflow-hidden shadow-none">
      <CardHeader className="space-y-3 border-b px-5 py-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle className="text-sm font-semibold text-heading">Daily activity</CardTitle>
            <CardDescription className="text-xs">{description}</CardDescription>
          </div>
          {rows.length && lead ? (
            <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5 rounded-lg border bg-slate-50/80 px-2.5 py-1">
                Active days
                <strong className="font-semibold tabular-nums text-heading">
                  {activeDays}/{rows.length}
                </strong>
              </span>
              {busiest && valueOf(busiest, lead.key) > 0 ? (
                <span className="inline-flex items-center gap-1.5 rounded-lg border bg-slate-50/80 px-2.5 py-1">
                  Busiest
                  <strong className="font-semibold tabular-nums text-heading">
                    {busiest.name} ({valueOf(busiest, lead.key).toLocaleString('en-IN')})
                  </strong>
                </span>
              ) : null}
              <span className="inline-flex items-center gap-1.5 rounded-lg border bg-slate-50/80 px-2.5 py-1">
                {lead.label}/day
                <strong className="font-semibold tabular-nums text-heading">
                  {(leadTotal / rows.length).toFixed(1)}
                </strong>
              </span>
            </div>
          ) : null}
        </div>
      </CardHeader>
      <CardContent className="grid min-w-0 gap-5 p-5 xl:grid-cols-12">
        <div className="min-w-0 xl:col-span-7">
          {/* Grouped bars up to a month: as lines, a day where every call
              connected drew Connected exactly over Calls and hid it. */}
          <EChart
            kind={data.length <= 31 ? 'bar' : 'line'}
            data={data}
            series={series}
            colors={colors}
            legendPosition="bottom"
            className="h-80 w-full sm:h-96"
            onHoverIndex={(index) => {
              setHoveredIndex(index);
              if (index !== null) {
                const nextPage = Math.floor(index / pageSize);
                if (table.getState().pagination.pageIndex !== nextPage) {
                  table.setPageIndex(nextPage);
                }
              }
            }}
          />
        </div>
        <div className="min-w-0 space-y-2 xl:col-span-5">
          <div ref={containerRef} className="overflow-hidden rounded-xl border [&>div]:max-h-96">
            <Table>
              <TableHeader className="sticky top-0 z-10 bg-slate-50/95 [&_th]:h-10 [&_th]:text-[10px] [&_th]:font-semibold [&_th]:tracking-wider [&_th]:text-heading-soft">
                {table.getHeaderGroups().map((group) => (
                  <TableRow key={group.id} className="hover:bg-transparent">
                    {group.headers.map((header) => (
                      <TableHead
                        key={header.id}
                        className={header.id === 'name' ? 'whitespace-nowrap' : 'text-right'}
                      >
                        {flexRender(header.column.columnDef.header, header.getContext())}
                      </TableHead>
                    ))}
                  </TableRow>
                ))}
              </TableHeader>
              <TableBody>
                {table.getRowModel().rows.map((row) => (
                  <TableRow
                    key={row.id}
                    ref={hoveredIndex === row.index ? activeRowRef : undefined}
                    data-hovered={hoveredIndex === row.index || undefined}
                    className="text-xs transition-colors hover:bg-slate-50/70 data-[hovered=true]:bg-blue-50/80 data-[hovered=true]:hover:bg-blue-50/80"
                  >
                    {row.getVisibleCells().map((cell) => (
                      <TableCell
                        key={cell.id}
                        className={
                          cell.column.id === 'name'
                            ? 'whitespace-nowrap font-semibold text-heading'
                            : 'text-right tabular-nums text-heading-soft'
                        }
                      >
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
                {!rows.length ? (
                  <TableRow>
                    <TableCell
                      colSpan={columns.length}
                      className="py-10 text-center text-xs text-muted-foreground"
                    >
                      No daily activity in this period.
                    </TableCell>
                  </TableRow>
                ) : null}
              </TableBody>
            </Table>
          </div>
          {rows.length > pageSize ? (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>
                {page * pageSize + 1}–{Math.min((page + 1) * pageSize, rows.length)} of{' '}
                {rows.length} days
              </span>
              <div className="flex gap-1">
                <Button
                  variant="outline"
                  size="icon"
                  className="size-8"
                  aria-label="Previous days"
                  disabled={!table.getCanPreviousPage()}
                  onClick={() => {
                    setHoveredIndex(null);
                    table.previousPage();
                  }}
                >
                  <ChevronLeft className="size-4" />
                </Button>
                <Button
                  variant="outline"
                  size="icon"
                  className="size-8"
                  aria-label="Next days"
                  disabled={!table.getCanNextPage()}
                  onClick={() => {
                    setHoveredIndex(null);
                    table.nextPage();
                  }}
                >
                  <ChevronRight className="size-4" />
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}
