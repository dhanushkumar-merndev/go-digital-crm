'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Search, X } from 'lucide-react';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { DateRangeField } from '@/components/shared/date-range-dialog';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { TablePagination } from '@/components/shared/table-pagination';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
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
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { PageSpec } from '@/lib/domain';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import { activityAreas, fetchFinanceActivity, type ActivityArea } from './finance-api';
import { FinanceCaseSheet } from './finance-case-sheet';
import { dateTime, financeEventLabel, useInvalidateFinance } from './finance-case-shared';

const areaLabels: Record<ActivityArea, string> = {
  ALL: 'All',
  CASES: 'Cases',
  DOCUMENTS: 'Documents',
  MONEY: 'DO and money',
  LENDERS: 'Lenders',
};

const adminActions: Record<string, string> = {
  'finance_lender.created': 'Lender added',
  'finance_lender.updated': 'Lender changed',
  'finance_lender.scheme_saved': 'Lender scheme saved',
  'finance_document_type.saved': 'Document checklist changed',
};

function actionLabel(action: string, metadata: Record<string, unknown> | null) {
  if (adminActions[action]) {
    const name = typeof metadata?.name === 'string' ? `: ${metadata.name}` : '';
    return `${adminActions[action]}${name}`;
  }
  return financeEventLabel(action.replace(/^finance_case\./, ''));
}

/** Finance Manager only: every Finance action from the audit trail. */
export function FinanceActivityLog({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const [area, setArea] = useState<ActivityArea>('ALL');
  const [actor, setActor] = useState('');
  const [range, setRange] = useState({ from: '', to: '' });
  const [searchText, setSearchText] = useState('');
  const search = useDebouncedValue(searchText, 300);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<25 | 50 | 100>(25);
  const [openCase, setOpenCase] = useState<string | null>(null);
  const invalidate = useInvalidateFinance();
  const input = { area, actor, ...range, search, page, pageSize };
  const query = useQuery({
    queryKey: ['finance-activity', ...workspaceQueryScope(session), input],
    queryFn: ({ signal }) => fetchFinanceActivity(input, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const header = <PageHeader spec={{ ...spec, primaryAction: undefined }} />;
  if (query.isPending)
    return (
      <PageShell>
        {header}
        <Skeleton className="h-10 rounded-lg" />
        <Skeleton className="h-96 rounded-xl" />
      </PageShell>
    );
  if (query.isError || !query.data)
    return (
      <PageShell>
        {header}
        <ErrorState
          title="The activity log could not be loaded"
          description="Only Finance Managers can read it."
          reference="GDM-FINANCE-ACTIVITY"
          onRetry={() => void query.refetch()}
        />
      </PageShell>
    );
  const data = query.data;
  const total = Object.values(data.area_counts).reduce((sum, value) => sum + value, 0);
  const filtersOn = Boolean(searchText || actor || range.from || range.to);
  return (
    <PageShell>
      {header}
      <UnderlineTabs
        ariaLabel="Activity areas"
        value={area}
        onValueChange={(next) => {
          setArea(next);
          setPage(1);
        }}
        tabs={activityAreas.map((value) => ({
          value,
          label: areaLabels[value],
          count: value === 'ALL' ? total : (data.area_counts[value] ?? 0),
        }))}
        rightSlot={
          filtersOn ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setSearchText('');
                setActor('');
                setRange({ from: '', to: '' });
                setPage(1);
              }}
            >
              Clear filters
            </Button>
          ) : null
        }
      />
      <Card className="sales-consultant-list-card border-slate-200/90 shadow-none">
        <CardContent className="grid grid-cols-1 items-end gap-3 p-4 sm:grid-cols-[1.6fr_1fr_1fr]">
          <label className="grid min-w-0 gap-1.5 text-xs font-medium text-label">
            Search
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="h-9 bg-white pr-8 pl-8 text-xs"
                placeholder="Booking no., customer or action"
                value={searchText}
                onChange={(event) => {
                  setSearchText(event.target.value);
                  setPage(1);
                }}
              />
              {searchText ? (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => {
                    setSearchText('');
                    setPage(1);
                  }}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                >
                  <X className="size-3.5" />
                </button>
              ) : null}
            </div>
          </label>
          <label className="grid min-w-0 gap-1.5 text-xs font-medium text-label">
            Person
            <Select
              value={actor || 'all'}
              onValueChange={(value) => {
                setActor(value === 'all' ? '' : String(value));
                setPage(1);
              }}
            >
              <SelectTrigger className="h-9 w-full bg-white text-xs" aria-label="Person">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Everyone</SelectItem>
                {data.people.map((person) => (
                  <SelectItem key={person.id} value={person.id}>
                    {person.name ?? 'Unknown'}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
          <div className="grid min-w-0 gap-1.5 text-xs font-medium text-label">
            Date
            <DateRangeField
              value={range}
              pastOnly
              title="Actions between"
              description="Show what was done in this period (IST)."
              placeholder="Any date"
              className="h-9 px-3 text-xs"
              aria-label="Activity date range"
              onApply={(next) => {
                setRange(next);
                setPage(1);
              }}
            />
          </div>
        </CardContent>
      </Card>
      <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
        <CardContent className="p-0">
          {data.rows.length === 0 ? (
            <div className="m-4 rounded-md border border-dashed p-10 text-center text-sm text-muted-foreground">
              Nothing recorded for these filters.
            </div>
          ) : (
            <div className={cn('overflow-x-auto', query.isFetching && 'opacity-70')}>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>When</TableHead>
                    <TableHead>Who</TableHead>
                    <TableHead>What</TableHead>
                    <TableHead>Case</TableHead>
                    <TableHead>Area</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.rows.map((row) => (
                    <TableRow
                      key={row.id}
                      className={cn(row.case_id && 'cursor-pointer')}
                      onClick={() => row.case_id && setOpenCase(row.case_id)}
                    >
                      <TableCell className="whitespace-nowrap text-xs">
                        {dateTime(row.created_at)}
                      </TableCell>
                      <TableCell className="text-xs">{row.actor_name ?? 'System'}</TableCell>
                      <TableCell className="text-sm text-heading">
                        {actionLabel(row.action, row.metadata)}
                      </TableCell>
                      <TableCell className="text-xs">
                        {row.case_number ? (
                          <>
                            <span className="block font-medium text-heading">
                              {row.case_number}
                            </span>
                            <span className="text-muted-foreground">{row.customer_name}</span>
                          </>
                        ) : (
                          '—'
                        )}
                      </TableCell>
                      <TableCell>
                        <Badge variant="secondary" className="rounded px-2 py-0 text-[11px]">
                          {areaLabels[row.area as ActivityArea] ?? row.area}
                        </Badge>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          <TablePagination
            page={page}
            pageSize={pageSize}
            total={data.total}
            onPageChange={setPage}
            onPageSizeChange={(size) => {
              setPageSize(size as 25 | 50 | 100);
              setPage(1);
            }}
          />
        </CardContent>
      </Card>
      <FinanceCaseSheet
        caseId={openCase}
        onClose={() => setOpenCase(null)}
        onChanged={invalidate}
      />
    </PageShell>
  );
}
