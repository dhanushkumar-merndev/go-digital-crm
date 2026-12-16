'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Plus, Search, ThumbsDown, ThumbsUp, X } from 'lucide-react';
import { usePathname, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { TablePagination } from '@/components/shared/table-pagination';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { istToday } from '@/components/ui/day-picker';
import { Input } from '@/components/ui/input';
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
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  fetchSalesExchangePage,
  rupees,
  salesViewLabels,
  salesViews,
  type SalesExchangeRow,
  type SalesExchangeView,
} from './exchange-api';
import { useSalesConsultantCache } from '@/features/sales-consultant/sales-consultant-cache';
import { ExchangeCaseSheet } from './exchange-case-sheet';
import { AnswerDialog } from './exchange-case-work';
import { ExchangeRequestDialog } from './exchange-request-dialog';
import { ExchangeStatusBadge, dateOnly, formatRegistration, whenLabel } from './exchange-shared';

// The Sales Consultant's Exchange page (owner plan 2026-12-16): the old cars they asked the
// Exchange desk to value, with the offer and its validity. They record the customer's answer to
// an offer; everything else is done by the desk.

export function SalesExchangeWorkspace({ spec }: { spec: PageSpec; role: string }) {
  const session = useWorkspaceSession();
  const scope = workspaceQueryScope(session);
  const salesConsultantCache = useSalesConsultantCache();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const initialView = searchParams.get('view') ?? '';
  const [view, setView] = useState<SalesExchangeView>(
    (salesViews as readonly string[]).includes(initialView)
      ? (initialView as SalesExchangeView)
      : 'OPEN',
  );
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [searchText, setSearchText] = useState('');
  const search = useDebouncedValue(searchText, 300);
  const [openCaseId, setOpenCaseId] = useState<string | null>(searchParams.get('case'));
  const [asking, setAsking] = useState(false);
  const [answer, setAnswer] = useState<{ row: SalesExchangeRow; accept: boolean } | null>(null);
  const query = useQuery({
    queryKey: ['sales-exchange', ...scope, view, search, page, pageSize],
    queryFn: ({ signal }) => fetchSalesExchangePage({ view, search, page, pageSize }, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const sync = (nextView: SalesExchangeView, caseId: string | null) => {
    const params = new URLSearchParams();
    params.set('view', nextView);
    if (caseId) params.set('case', caseId);
    replaceQueryString(pathname, params.toString());
  };
  const openCase = (caseId: string | null) => {
    setOpenCaseId(caseId);
    sync(view, caseId);
  };
  const changeView = (next: SalesExchangeView) => {
    setView(next);
    setPage(1);
    sync(next, openCaseId);
  };

  const header = (
    <PageHeader
      spec={{ ...spec, primaryAction: undefined }}
      actions={
        query.data?.can_request ? (
          <Button size="sm" onClick={() => setAsking(true)}>
            <Plus className="size-3.5" />
            Ask for valuation
          </Button>
        ) : null
      }
    />
  );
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
          title="Your exchange requests could not be loaded"
          description="Try again. If it keeps failing, your Exchange permission may have changed."
          reference="GDM-SALES-EXCHANGE"
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </PageShell>
    );

  const data = query.data;
  const today = istToday();
  return (
    <PageShell>
      {header}
      <UnderlineTabs
        ariaLabel="Exchange requests"
        value={view}
        onValueChange={(next) => changeView(next as SalesExchangeView)}
        tabs={salesViews.map((value) => ({
          value,
          label: salesViewLabels[value],
          count: data.view_counts[value] ?? 0,
        }))}
      />
      <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
        <CardContent className="p-0">
          <div className="border-b border-slate-100 p-4">
            <div className="relative max-w-md">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="h-9 bg-white pr-8 pl-8 text-xs"
                placeholder="Case, registration, customer, phone, booking"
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
                  onClick={() => setSearchText('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                >
                  <X className="size-3.5" />
                </button>
              ) : null}
            </div>
          </div>
          {data.rows.length === 0 ? (
            <div className="m-4 rounded-md border border-dashed p-10 text-center text-sm text-muted-foreground">
              {view === 'OPEN'
                ? 'No open exchange. Ask for a valuation when a customer wants to trade in a car.'
                : 'No exchanges here.'}
            </div>
          ) : (
            <div className={cn('overflow-x-auto', query.isFetching && 'opacity-70')}>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Case</TableHead>
                    <TableHead>Customer</TableHead>
                    <TableHead>Old car</TableHead>
                    <TableHead className="text-right">Expected</TableHead>
                    <TableHead className="text-right">Offer</TableHead>
                    <TableHead>Stage</TableHead>
                    <TableHead>Exchange desk</TableHead>
                    <TableHead className="text-right">Answer</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.rows.map((row) => {
                    const expired =
                      row.status === 'OFFERED' &&
                      row.offer_valid_until !== null &&
                      row.offer_valid_until < today;
                    const price = row.agreed_value ?? row.offered_value;
                    return (
                      <TableRow
                        key={row.id}
                        className="cursor-pointer hover:bg-slate-50/80"
                        onClick={() => openCase(row.id)}
                      >
                        <TableCell>
                          <span className="block font-medium text-heading">{row.case_number}</span>
                          <span className="block text-[11px] text-muted-foreground">
                            {row.booking_number ?? 'Before booking'}
                          </span>
                        </TableCell>
                        <TableCell className="max-w-44">
                          <span className="block truncate text-heading">{row.customer_name}</span>
                          <span className="block text-[11px] text-muted-foreground">
                            {row.customer_phone ?? '—'}
                          </span>
                        </TableCell>
                        <TableCell className="max-w-52 text-xs">
                          <span className="block truncate text-heading">{row.vehicle ?? '—'}</span>
                          <span className="block text-[11px] text-muted-foreground">
                            {row.registration ? formatRegistration(row.registration) : '—'}
                          </span>
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-right text-xs tabular-nums">
                          {rupees(row.expected_value)}
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-right text-xs tabular-nums">
                          {price ? rupees(price) : '—'}
                          {row.status === 'OFFERED' && row.offer_valid_until ? (
                            <span
                              className={cn(
                                'block text-[11px]',
                                expired ? 'text-rose-700' : 'text-muted-foreground',
                              )}
                            >
                              {expired ? 'expired' : `till ${dateOnly(row.offer_valid_until)}`}
                            </span>
                          ) : row.credit_amount !== null ? (
                            <span className="block text-[11px] text-emerald-700">
                              credited {rupees(row.credit_amount)}
                            </span>
                          ) : null}
                        </TableCell>
                        <TableCell>
                          <ExchangeStatusBadge status={row.status} />
                          <span className="mt-1 block max-w-44 truncate text-[11px] text-muted-foreground">
                            {row.close_reason ??
                              (row.inspection_at && row.status === 'INSPECTION_SCHEDULED'
                                ? `Inspection ${whenLabel(row.inspection_at)}`
                                : row.stage)}
                          </span>
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-xs">
                          {row.assigned_user_name ?? (
                            <span className="text-muted-foreground">Not taken yet</span>
                          )}
                        </TableCell>
                        <TableCell
                          className="whitespace-nowrap text-right"
                          onClick={(event) => event.stopPropagation()}
                        >
                          {row.status === 'OFFERED' ? (
                            <span className="inline-flex gap-1">
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-7"
                                onClick={() => setAnswer({ row, accept: false })}
                              >
                                <ThumbsDown className="size-3.5" />
                                Declined
                              </Button>
                              <Button
                                size="sm"
                                className="h-7"
                                disabled={expired}
                                onClick={() => setAnswer({ row, accept: true })}
                              >
                                <ThumbsUp className="size-3.5" />
                                Accepted
                              </Button>
                            </span>
                          ) : (
                            <span className="text-xs text-muted-foreground">—</span>
                          )}
                        </TableCell>
                      </TableRow>
                    );
                  })}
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
              setPageSize(size);
              setPage(1);
            }}
          />
        </CardContent>
      </Card>
      {asking ? (
        <ExchangeRequestDialog
          onClose={() => setAsking(false)}
          onDone={(id) => {
            salesConsultantCache.invalidate('exchange.changed');
            openCase(id);
          }}
        />
      ) : null}
      {answer ? (
        <AnswerDialog
          detail={{
            id: answer.row.id,
            version: answer.row.version,
            case_number: answer.row.case_number,
            price: {
              offered_value: answer.row.offered_value,
              offer_valid_until: answer.row.offer_valid_until,
            },
          }}
          accept={answer.accept}
          onClose={() => setAnswer(null)}
        />
      ) : null}
      <ExchangeCaseSheet caseId={openCaseId} onClose={() => openCase(null)} />
    </PageShell>
  );
}
