'use client';

import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { GitCompareArrows } from 'lucide-react';
import { useState, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  useReactTable,
} from '@tanstack/react-table';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { SearchSelect } from '@/components/ui/search-select';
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
import { CatalogSharingCard } from './catalog-sharing-card';
import { ComparisonAiCard } from './comparison-ai-card';
import {
  fetchVehicleComparison,
  searchComparisonVehicles,
  type ComparisonVehicle,
} from './competitor-comparison-api';

function VehicleSelector({
  ownOnly,
  value,
  onChange,
}: {
  ownOnly: boolean;
  value: string;
  onChange: (id: string) => void;
}) {
  const session = useWorkspaceSession();
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const term = useDebouncedValue(search, 300);
  const query = useQuery({
    queryKey: ['comparison-vehicles', ...workspaceQueryScope(session), ownOnly, term, page],
    queryFn: ({ signal }) => searchComparisonVehicles(term, ownOnly, page, signal),
    staleTime: 60_000,
  });
  return (
    <div className="space-y-2">
      <p className="text-sm font-medium">{ownOnly ? 'Our vehicle' : 'Compare with'}</p>
      <SearchSelect
        aria-label={ownOnly ? 'Our vehicle' : 'Compare with'}
        value={value}
        onValueChange={onChange}
        search={search}
        onSearchChange={(next) => {
          setSearch(next);
          setPage(1);
        }}
        options={query.data?.records.map((row) => ({
          value: row.id,
          label: row.manufacturer + ' ' + row.model + ' · ' + row.variant,
          description:
            row.dealership_name + (row.is_own ? ' · Your dealership' : ' · Dealer-provided'),
        }))}
        isPending={query.isPending}
        isFetching={query.isFetching}
        isError={query.isError}
        placeholder="Select a model / variant"
        searchPlaceholder="Search company, model or dealership"
        emptyMessage="No accessible models found."
      />
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span>{query.data ? query.data.total + ' variants' : 'Loading variants…'}</span>
        <div className="flex gap-1">
          <Button
            size="sm"
            variant="ghost"
            disabled={page === 1 || query.isFetching}
            onClick={() => setPage((p) => p - 1)}
          >
            Previous
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={!query.data || page * 25 >= query.data.total || query.isFetching}
            onClick={() => setPage((p) => p + 1)}
          >
            Next
          </Button>
        </div>
      </div>
    </div>
  );
}
function display(value: unknown, key?: string) {
  if (value === null || value === undefined || value === '') return 'Not specified';
  if (value === false || value === 'NOT_AVAILABLE') return 'Not available';
  if (key === 'ex_showroom_price' && typeof value === 'number')
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
      maximumFractionDigits: 0,
    }).format(value);
  if (Array.isArray(value)) return value.join(', ');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}
/** "118 bhp" is 118 with the unit "bhp"; anything that is not one number with a unit is left out. */
function measured(value: unknown) {
  if (typeof value === 'number') return { number: value, unit: '' };
  const match =
    typeof value === 'string' &&
    /^\s*([\d,]+(?:\.\d+)?)\s*([a-z%/ .]*?)\s*(?:\(.*\))?$/i.exec(value);
  return match
    ? { number: Number(match[1]!.replaceAll(',', '')), unit: match[2]!.trim().toLowerCase() }
    : null;
}
const barColors = ['#2563eb', '#94a3b8'];
/** Side-by-side bars for the figures both cars have in the same unit. */
function MeasureBars({ ours, other }: { ours: ComparisonVehicle; other: ComparisonVehicle }) {
  const rows = Object.keys(ours.specifications)
    .flatMap((key) => {
      const a = measured(ours.specifications[key]);
      const b = measured(other.specifications[key]);
      return a && b && a.unit === b.unit && Math.max(a.number, b.number) > 0
        ? [{ key, values: [a.number, b.number] }]
        : [];
    })
    .slice(0, 8);
  if (!rows.length) return null;
  const cars = [ours, other];
  return (
    <Card className="border-slate-200/90 p-4 shadow-none">
      <div className="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-xs">
        {cars.map((car, index) => (
          <span key={index} className="flex items-center gap-1.5">
            <span className="size-2.5 rounded-sm" style={{ background: barColors[index] }} />
            {car.model} · {car.variant}
          </span>
        ))}
      </div>
      <div className="grid gap-x-8 gap-y-4 md:grid-cols-2">
        {rows.map((row) => (
          <div key={row.key}>
            <p className="mb-1 text-xs font-medium text-heading">{specName(row.key)}</p>
            {row.values.map((value, index) => (
              <div key={index} className="mb-1 flex items-center gap-2">
                <span className="h-2.5 flex-1 overflow-hidden rounded-full bg-muted">
                  <span
                    className="block h-full rounded-full"
                    style={{
                      width: `${(100 * value) / Math.max(...row.values)}%`,
                      background: barColors[index],
                    }}
                  />
                </span>
                <span className="w-28 text-right text-xs tabular-nums text-heading-soft">
                  {display(cars[index]!.specifications[row.key], row.key)}
                </span>
              </div>
            ))}
          </div>
        ))}
      </div>
    </Card>
  );
}
const sameVehicle = (ours: ComparisonVehicle, other: ComparisonVehicle) =>
  ours.id === other.id ||
  [...Object.keys(ours.specifications), ...Object.keys(other.specifications)].every(
    (key) => display(ours.specifications[key], key) === display(other.specifications[key], key),
  );
const specName = (key: string) =>
  key.replaceAll('_', ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
type SpecRow = { name: string; ours: string; other: string };
const column = createColumnHelper<SpecRow>();
function SpecificationTable({
  ours,
  other,
}: {
  ours: ComparisonVehicle;
  other: ComparisonVehicle;
}) {
  const [filter, setFilter] = useState<'all' | 'diff'>('all');
  const allRows = useMemo(
    () =>
      Array.from(
        new Set([...Object.keys(ours.specifications), ...Object.keys(other.specifications)]),
      )
        .sort()
        .map((key) => ({
          name: specName(key),
          ours: display(ours.specifications[key], key),
          other: display(other.specifications[key], key),
        })),
    [ours, other],
  );
  const diffCount = useMemo(
    () => allRows.filter((row) => row.ours !== row.other).length,
    [allRows],
  );
  const data = useMemo(
    () => (filter === 'diff' ? allRows.filter((row) => row.ours !== row.other) : allRows),
    [allRows, filter],
  );
  const columns = useMemo(
    () => [
      column.accessor('name', { header: 'Specification' }),
      column.accessor('ours', {
        header: () => (
          <div>
            {ours.manufacturer} {ours.model} · {ours.variant}
            <p className="mt-1 text-xs font-normal">{ours.dealership_name} · Our vehicle</p>
          </div>
        ),
      }),
      column.accessor('other', {
        header: () => (
          <div>
            {other.manufacturer} {other.model} · {other.variant}
            <p className="mt-1 text-xs font-normal">
              {other.dealership_name} · {other.is_own ? 'Our vehicle' : 'Shared vehicle'}
            </p>
          </div>
        ),
      }),
    ],
    [ours, other],
  );
  const table = useReactTable({ data, columns, getCoreRowModel: getCoreRowModel() });
  return (
    <Card className="overflow-hidden border-slate-200/90 shadow-none">
      <CardHeader className="flex flex-col gap-3 border-b border-slate-100 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle className="text-base">Specification comparison</CardTitle>
          <Badge variant="secondary">Dealer-provided</Badge>
        </div>
        <UnderlineTabs
          ariaLabel="Filter comparison specifications"
          value={filter}
          onValueChange={(value) => setFilter(value as typeof filter)}
          tabs={[
            { value: 'all', label: `All specs (${allRows.length})` },
            { value: 'diff', label: `Differences (${diffCount})` },
          ]}
        />
      </CardHeader>
      <CardContent className="overflow-x-auto p-0">
        <Table>
          <TableHeader>
            {table.getHeaderGroups().map((group) => (
              <TableRow key={group.id}>
                {group.headers.map((header) => (
                  <TableHead key={header.id}>
                    {flexRender(header.column.columnDef.header, header.getContext())}
                  </TableHead>
                ))}
              </TableRow>
            ))}
          </TableHeader>
          <TableBody>
            {table.getRowModel().rows.map((row) => {
              const differs = row.original.ours !== row.original.other;
              return (
                <TableRow
                  key={row.id}
                  className={differs ? 'bg-amber-50/30 hover:bg-amber-50/50' : undefined}
                >
                  {row.getVisibleCells().map((cell) => (
                    <TableCell key={cell.id}>
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </TableCell>
                  ))}
                </TableRow>
              );
            })}
            {!data.length ? (
              <TableRow>
                <TableCell colSpan={3} className="py-10 text-center text-muted-foreground">
                  {allRows.length
                    ? 'Both vehicles match across every recorded specification.'
                    : 'No specifications recorded. Ask your administrator to update vehicle variants.'}
                </TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}
export function CompetitorComparisonWorkspace({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const [ourId, setOurId] = useState('');
  const [otherId, setOtherId] = useState('');
  const query = useQuery({
    queryKey: ['vehicle-comparison', ...workspaceQueryScope(session), ourId, otherId],
    queryFn: ({ signal }) => fetchVehicleComparison(ourId, otherId, signal),
    enabled: Boolean(ourId && otherId),
    // Specifications change rarely; a withdrawn share surfaces on the next read
    // instead of polling every 15 seconds while the page is open.
    staleTime: 5 * 60_000,
    retry: false,
  });
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="Compare dealership-provided specifications side by side. A missing value is not proof a feature is absent."
      />
      <Card className="border-slate-200/90 shadow-none">
        <CardContent className="grid grid-cols-1 gap-5 p-5 lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
          <VehicleSelector ownOnly value={ourId} onChange={setOurId} />
          <span className="self-center justify-self-center rounded-full bg-blue-50 px-3 py-2 text-xs font-semibold text-primary">
            VS
          </span>
          <VehicleSelector ownOnly={false} value={otherId} onChange={setOtherId} />
        </CardContent>
      </Card>
      {query.isError ? (
        <ErrorState
          title="Comparison unavailable"
          description="A dealership may have withdrawn sharing or deactivated this model."
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : query.data ? (
        <>
          <MeasureBars ours={query.data.ours} other={query.data.other} />
          <SpecificationTable ours={query.data.ours} other={query.data.other} />
          {sameVehicle(query.data.ours, query.data.other) ? (
            <Card className="p-4 text-sm text-muted-foreground shadow-none">
              Both sides have the same details, so there is nothing to compare. Choose a different
              vehicle.
            </Card>
          ) : (
            <ComparisonAiCard key={JSON.stringify(query.data)} ourId={ourId} otherId={otherId} />
          )}
        </>
      ) : (
        <Card className="border-slate-200/90 shadow-none">
          <CardContent className="p-6">
            <EmptyState
              bare
              icon={GitCompareArrows}
              title={ourId && otherId ? 'Loading comparison…' : 'Select two vehicles to compare'}
              description="Pick one of your models on the left and a shared or competitor model on the right."
            />
          </CardContent>
        </Card>
      )}
      <CatalogSharingCard />
    </PageShell>
  );
}
