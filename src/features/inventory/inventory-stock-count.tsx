'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, ClipboardList, HelpCircle, ScanLine, XCircle } from 'lucide-react';
import { useState } from 'react';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { ErrorState } from '@/components/shared/page-states';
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
import { toast } from '@/components/ui/toast';
import { humanizeEnum } from '@/lib/format';
import { cn } from '@/lib/utils';
import type { InventoryBranch } from './inventory-api';
import {
  closeStockCount,
  fetchStockCount,
  markStockCountLine,
  startStockCount,
  stockCountErrorText,
  type StockCountLine,
} from './inventory-stock-count-api';

type LineFilter = 'TODO' | 'FOUND' | 'MISSING' | 'EXTRA' | 'ALL';

/** Vehicle Inventory → Stock count: walk the yard, tick each car, close for the mismatch report. */
export function InventoryStockCount({
  queryScope,
  branches,
}: {
  queryScope: readonly unknown[];
  branches: InventoryBranch[];
}) {
  const client = useQueryClient();
  const [branchId, setBranchId] = useState(branches[0]?.id ?? '');
  const [vin, setVin] = useState('');
  const [filter, setFilter] = useState<LineFilter>('TODO');
  const [lineSearch, setLineSearch] = useState('');
  const key = ['inventory-stock-count', ...queryScope, branchId];
  const state = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => fetchStockCount({ branchId }, signal),
    enabled: Boolean(branchId),
  });
  const refresh = () => void client.invalidateQueries({ queryKey: ['inventory-stock-count'] });
  const start = useMutation({
    mutationFn: () => startStockCount(branchId),
    onSuccess: refresh,
    onError: (error) =>
      toast.add({ type: 'error', title: 'Not started', description: stockCountErrorText(error) }),
  });
  const mark = useMutation({
    mutationFn: (input: { vin: string; result: 'FOUND' | 'MISSING' | 'CLEAR' }) =>
      markStockCountLine({ countId: state.data?.count?.id ?? '', ...input }),
    onSuccess: (result, input) => {
      if (input.result === 'FOUND' && !result.expected)
        toast.add({
          type: 'warning',
          title: `${input.vin} is not on this branch's list`,
          description: 'Added as an extra car. The report shows where it should be.',
        });
      setVin('');
      refresh();
    },
    onError: (error) =>
      toast.add({ type: 'error', title: 'Not marked', description: stockCountErrorText(error) }),
  });
  const close = useMutation({
    mutationFn: () => closeStockCount(state.data?.count?.id ?? '', state.data?.count?.version ?? 1),
    onSuccess: (summary) => {
      toast.add({
        type: summary.missing || summary.extra ? 'warning' : 'success',
        title: 'Stock count closed',
        description: `${summary.found} found · ${summary.missing} missing · ${summary.extra} extra`,
      });
      refresh();
    },
    onError: (error) =>
      toast.add({ type: 'error', title: 'Not closed', description: stockCountErrorText(error) }),
  });

  const branchPicker = (
    <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
      Branch
      <Select value={branchId} onValueChange={setBranchId}>
        <SelectTrigger className="h-8 w-full" aria-label="Branch">
          <SelectValue placeholder="Pick a branch" />
        </SelectTrigger>
        <SelectContent>
          {branches.map((branch) => (
            <SelectItem key={branch.id} value={branch.id}>
              {branch.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </label>
  );

  if (state.isPending) return <Skeleton className="h-96 rounded-xl" />;
  if (state.isError || !state.data)
    return (
      <ErrorState
        title="The stock count could not be loaded"
        reference="GDM-INVENTORY-STOCK-COUNT"
        onRetry={() => void state.refetch()}
      />
    );
  const { count, history, is_lead: isLead } = state.data;
  const lines = count?.lines ?? [];
  const expected = lines.filter((line) => line.expected).length;
  const found = lines.filter((line) => line.result === 'FOUND').length;
  const missing = lines.filter((line) => line.result === 'MISSING').length;
  const extra = lines.filter((line) => line.result === 'EXTRA').length;
  const todo = lines.filter((line) => line.expected && !line.result).length;
  const visible = lines.filter(
    (line) =>
      (filter === 'ALL' ||
        (filter === 'TODO' ? line.expected && !line.result : line.result === filter)) &&
      (!lineSearch.trim() ||
        `${line.vin} ${line.vehicle ?? ''} ${line.yard_location ?? ''}`
          .toLowerCase()
          .includes(lineSearch.trim().toLowerCase())),
  );

  return (
    <div className="space-y-5">
      <KpiGrid
        metrics={[
          {
            label: 'On the list',
            value: String(expected),
            helper: count ? `${count.branch_name}` : 'Start a count to build the list',
            icon: ClipboardList,
            tone: 'bg-slate-100 text-slate-700',
          },
          {
            label: 'Found',
            value: String(found),
            helper: `${todo} still to tick`,
            icon: CheckCircle2,
            tone: 'bg-emerald-50 text-emerald-700',
          },
          {
            label: 'Missing',
            value: String(missing),
            helper: 'Not in the yard',
            icon: XCircle,
            tone: missing ? 'bg-rose-50 text-rose-700' : 'bg-slate-100 text-slate-600',
          },
          {
            label: 'Extra',
            value: String(extra),
            helper: 'In the yard, not on the list',
            icon: HelpCircle,
            tone: extra ? 'bg-amber-50 text-amber-700' : 'bg-slate-100 text-slate-600',
          },
        ]}
      />
      <Card className="sales-consultant-list-card border-slate-200/90 shadow-none">
        <CardContent className="space-y-3 p-4">
          {!count ? (
            <div className="grid grid-cols-1 items-end gap-2.5 sm:grid-cols-[1fr_auto]">
              {branchPicker}
              {isLead ? (
                <Button
                  className="h-8"
                  disabled={!branchId || start.isPending}
                  onClick={() => start.mutate()}
                >
                  {start.isPending ? 'Starting…' : 'Start a stock count'}
                </Button>
              ) : (
                <span className="text-xs text-muted-foreground">
                  No count is open. The Inventory Manager starts one.
                </span>
              )}
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 items-end gap-2.5 sm:grid-cols-[1fr_1.6fr_1.2fr_auto]">
                {branchPicker}
                <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
                  Scan or type a VIN in the yard
                  <form
                    className="flex gap-1.5"
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (vin.trim()) mark.mutate({ vin: vin.trim(), result: 'FOUND' });
                    }}
                  >
                    <div className="relative flex-1">
                      <ScanLine className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                      <Input
                        className="h-8 bg-white pl-8 font-mono text-[11px] uppercase"
                        placeholder="VIN"
                        value={vin}
                        onChange={(event) => setVin(event.target.value)}
                      />
                    </div>
                    <Button type="submit" size="sm" className="h-8" disabled={mark.isPending}>
                      Found
                    </Button>
                  </form>
                </label>
                <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
                  Show
                  <Select value={filter} onValueChange={(value) => setFilter(value as LineFilter)}>
                    <SelectTrigger className="h-8 w-full" aria-label="Show">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="TODO">Still to tick ({todo})</SelectItem>
                      <SelectItem value="FOUND">Found ({found})</SelectItem>
                      <SelectItem value="MISSING">Missing ({missing})</SelectItem>
                      <SelectItem value="EXTRA">Extra ({extra})</SelectItem>
                      <SelectItem value="ALL">All ({lines.length})</SelectItem>
                    </SelectContent>
                  </Select>
                </label>
                {isLead ? (
                  <Button
                    variant="outline"
                    className="h-8"
                    disabled={close.isPending}
                    onClick={() => close.mutate()}
                  >
                    {close.isPending
                      ? 'Closing…'
                      : `Close count${todo ? ` (${todo} untick = missing)` : ''}`}
                  </Button>
                ) : null}
              </div>
              <Input
                className="h-8 bg-white text-[10px]"
                placeholder="Find in the list: VIN, model or yard"
                value={lineSearch}
                onChange={(event) => setLineSearch(event.target.value)}
              />
            </>
          )}
        </CardContent>
      </Card>
      {count ? (
        <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
          <CardContent className="p-0">
            <div className={cn('overflow-x-auto', state.isFetching && 'opacity-70')}>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="uppercase">Car</TableHead>
                    <TableHead className="uppercase">Yard</TableHead>
                    <TableHead className="uppercase">Status in CRM</TableHead>
                    <TableHead className="uppercase">Count</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visible.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={5} className="py-8 text-center text-muted-foreground">
                        {filter === 'TODO' ? 'Every car is ticked.' : 'Nothing here.'}
                      </TableCell>
                    </TableRow>
                  ) : (
                    visible
                      .slice(0, 300)
                      .map((line) => (
                        <CountRow
                          key={line.id}
                          line={line}
                          busy={mark.isPending}
                          onMark={(result) => mark.mutate({ vin: line.vin, result })}
                        />
                      ))
                  )}
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>
      ) : null}
      {history.length ? (
        <Card className="overflow-hidden border-slate-200/90 shadow-none">
          <CardContent className="p-4">
            <p className="mb-2 text-sm font-semibold text-heading">Past counts</p>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="uppercase">Branch</TableHead>
                  <TableHead className="uppercase">Started</TableHead>
                  <TableHead className="uppercase">Closed</TableHead>
                  <TableHead className="text-right uppercase">On list</TableHead>
                  <TableHead className="text-right uppercase">Missing</TableHead>
                  <TableHead className="text-right uppercase">Extra</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {history.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell>{row.branch_name}</TableCell>
                    <TableCell className="text-xs">
                      {new Date(row.started_at).toLocaleDateString('en-IN')}
                    </TableCell>
                    <TableCell className="text-xs">
                      {row.closed_at ? new Date(row.closed_at).toLocaleDateString('en-IN') : 'Open'}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{row.expected}</TableCell>
                    <TableCell
                      className={cn('text-right tabular-nums', row.missing > 0 && 'text-rose-700')}
                    >
                      {row.missing}
                    </TableCell>
                    <TableCell
                      className={cn('text-right tabular-nums', row.extra > 0 && 'text-amber-700')}
                    >
                      {row.extra}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}

function CountRow({
  line,
  busy,
  onMark,
}: {
  line: StockCountLine;
  busy: boolean;
  onMark: (result: 'FOUND' | 'MISSING' | 'CLEAR') => void;
}) {
  return (
    <TableRow>
      <TableCell>
        <span className="block font-medium text-heading">{line.vehicle ?? 'Unknown car'}</span>
        <span className="text-xs text-muted-foreground">
          {line.vin}
          {line.color ? ` · ${line.color}` : ''}
        </span>
      </TableCell>
      <TableCell className="text-xs">{line.yard_location ?? '—'}</TableCell>
      <TableCell className="text-xs">
        {line.car_status ? humanizeEnum(line.car_status) : 'Not in the CRM'}
        {line.stock_class === 'TEST_DRIVE' ? ' · demo car' : ''}
        {line.home_branch ? (
          <span className="block text-amber-700">Belongs to {line.home_branch}</span>
        ) : null}
      </TableCell>
      <TableCell>
        {line.result === 'FOUND' ? (
          <Badge variant="success">Found</Badge>
        ) : line.result === 'MISSING' ? (
          <Badge variant="destructive">Missing</Badge>
        ) : line.result === 'EXTRA' ? (
          <Badge variant="warning">Extra</Badge>
        ) : (
          <Badge variant="secondary">Not ticked</Badge>
        )}
      </TableCell>
      <TableCell className="text-right">
        {line.expected ? (
          <div className="flex justify-end gap-1">
            <Button size="sm" variant="outline" disabled={busy} onClick={() => onMark('FOUND')}>
              Found
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => onMark('MISSING')}>
              Missing
            </Button>
            {line.result ? (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => onMark('CLEAR')}>
                Undo
              </Button>
            ) : null}
          </div>
        ) : null}
      </TableCell>
    </TableRow>
  );
}
