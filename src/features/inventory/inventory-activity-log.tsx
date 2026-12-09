'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Search } from 'lucide-react';
import { useState } from 'react';
import { z } from 'zod';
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
import { humanizeEnum } from '@/lib/format';
import { createClient } from '@/lib/supabase/client';
import { readRpc } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';

// Inventory Activity Log (Inventory Manager): every stock-desk action, who did it and when.

const areas = ['ALL', 'REQUESTS', 'CARS', 'ORDERS', 'TRANSFERS', 'FLEET', 'ACCESSORIES'] as const;
type Area = (typeof areas)[number];
const areaLabels: Record<Area, string> = {
  ALL: 'All',
  REQUESTS: 'Requests',
  CARS: 'Cars and allocation',
  ORDERS: 'Stock orders',
  TRANSFERS: 'Transfers',
  FLEET: 'Test-drive fleet',
  ACCESSORIES: 'Accessories',
};
const areaVariant: Record<string, 'info' | 'success' | 'warning' | 'secondary' | 'destructive'> = {
  REQUESTS: 'warning',
  CARS: 'info',
  ORDERS: 'secondary',
  TRANSFERS: 'success',
  FLEET: 'info',
  ACCESSORIES: 'secondary',
};

/** Plain sentences for the audit actions the stock desk writes. */
const actionLabels: Record<string, string> = {
  'inventory.stock_created': 'Received a car into stock',
  'inventory.stock_updated': 'Edited car details',
  'inventory.stock_status_changed': 'Changed a car’s status',
  'inventory.stock_allocated': 'Allocated a car to a booking',
  'inventory.allocation_released': 'Released a car from a booking',
  'inventory.allocation_replaced': 'Replaced the car on a booking',
  'inventory.fleet_car_assigned': 'Assigned a demo car to a test drive',
  'inventory.fleet_car_updated': 'Updated a demo car',
  'inventory.fleet_car_added': 'Added a car to the test-drive fleet',
  'inventory.fleet_car_retired': 'Retired a demo car',
  'inventory_request.claimed': 'Took a request',
  'inventory_request.unclaimed': 'Put a request back in the queue',
  'inventory_request.reassigned': 'Reassigned a request',
  'inventory_request.failed': 'Marked a request failed',
  'inventory_request.reopened': 'Reopened a request',
  'inventory_request.note': 'Added a note to a request',
  'stock_order.created': 'Placed a stock order',
  'stock_order.dispatch': 'Marked an order dispatched',
  'stock_order.reschedule': 'Changed an order’s arrival date',
  'stock_order.cancel': 'Cancelled a stock order',
  'stock_order.received': 'Received cars from an order',
  'stock_transfer.requested': 'Requested a car from another branch',
  'stock_transfer.sent': 'Sent a car to another branch',
  'stock_transfer.dispatch': 'Dispatched a transfer',
  'stock_transfer.receive': 'Accepted a transferred car',
  'stock_transfer.reject': 'Rejected a transferred car',
  'stock_transfer.cancel': 'Cancelled a transfer request',
  'stock_transfer.reschedule': 'Changed a transfer’s arrival date',
  'accessory.saved': 'Saved an accessory in the catalogue',
  'accessory.stock_received': 'Received accessory stock',
  'accessory.stock_adjusted': 'Adjusted accessory stock',
  'accessory.allocate': 'Reserved an accessory for a booking',
  'accessory.fit': 'Fitted an accessory',
  'accessory.cancel': 'Cancelled or returned an accessory',
};

const statusWords =
  /\b(AVAILABLE|RESERVED|ALLOCATED|INCOMING|IN_TRANSIT|HOLD|READY_FOR_DELIVERY|DELIVERED)\b/g;

/** Status changes store "(ALLOCATED to READY_FOR_DELIVERY)"; show words instead. */
function readable(text: string) {
  return text.replace(statusWords, (code) => humanizeEnum(code).toLowerCase());
}

function actionLabel(action: string) {
  return actionLabels[action] ?? humanizeEnum(action.split('.').pop()?.toUpperCase() ?? action);
}

/** The few metadata fields that identify what was touched, in a readable line. */
function details(metadata: Record<string, unknown> | null) {
  if (!metadata) return '';
  const pick = (key: string) => {
    const value = metadata[key];
    return typeof value === 'string' || typeof value === 'number' ? String(value) : null;
  };
  return [
    pick('booking_number'),
    pick('transfer_number'),
    pick('order_number'),
    pick('vin'),
    pick('registration_number'),
    pick('new_unit') ? `${pick('old_unit')} → ${pick('new_unit')}` : null,
    pick('reason') ? humanizeEnum(pick('reason')) : null,
  ]
    .filter(Boolean)
    .map((part) => readable(String(part)))
    .join(' · ');
}

const logSchema = z.object({
  total: z.coerce.number().int().nonnegative(),
  counts: z.record(z.string(), z.coerce.number()).nullable(),
  actors: z.array(z.object({ id: z.uuid(), name: z.string().nullable() })),
  rows: z.array(
    z.object({
      id: z.coerce.string(),
      created_at: z.string(),
      action: z.string(),
      area: z.string(),
      actor_name: z.string().nullable(),
      branch_name: z.string().nullable(),
      metadata: z.record(z.string(), z.unknown()).nullable(),
    }),
  ),
});

export function InventoryActivityLog({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const [area, setArea] = useState<Area>('ALL');
  const [actorId, setActorId] = useState('');
  const [searchText, setSearchText] = useState('');
  const search = useDebouncedValue(searchText, 300);
  const [range, setRange] = useState({ from: '', to: '' });
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const query = useQuery({
    queryKey: [
      'inventory-activity-log',
      ...workspaceQueryScope(session),
      area,
      actorId,
      search,
      range,
      page,
      pageSize,
    ],
    queryFn: async ({ signal }) =>
      logSchema.parse(
        await readRpc(
          createClient().rpc('get_inventory_activity_log', {
            target_area: area,
            target_actor_id: actorId || null,
            target_search: search.trim() || null,
            target_from: range.from || null,
            target_to: range.to || null,
            page_number: page,
            page_size: pageSize,
          }),
          signal,
        ),
      ),
    placeholderData: keepPreviousData,
  });
  const header = <PageHeader spec={{ ...spec, primaryAction: undefined }} />;
  if (query.isPending)
    return (
      <PageShell>
        {header}
        <Skeleton className="h-96 rounded-xl" />
      </PageShell>
    );
  if (query.isError || !query.data)
    return (
      <PageShell>
        {header}
        <ErrorState
          title="The activity log could not be loaded"
          description="Only the Inventory Manager can see the activity log."
          reference="GDM-INVENTORY-ACTIVITY"
          onRetry={() => void query.refetch()}
        />
      </PageShell>
    );
  const data = query.data;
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
        tabs={areas.map((key) => ({
          value: key,
          label: areaLabels[key],
          count: data.counts?.[key] ?? 0,
        }))}
      />
      <Card className="sales-consultant-list-card border-slate-200/90 shadow-none">
        <CardContent className="p-4">
          <div className="grid grid-cols-1 items-end gap-2.5 sm:grid-cols-[2fr_1fr_1.1fr]">
            <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
              Search
              <div className="relative">
                <Search className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="h-8 bg-white pl-8 text-[10px]"
                  placeholder="VIN, booking, transfer, reason or person"
                  value={searchText}
                  onChange={(event) => {
                    setSearchText(event.target.value);
                    setPage(1);
                  }}
                />
              </div>
            </label>
            <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
              Person
              <Select
                value={actorId || 'all'}
                onValueChange={(value) => {
                  setActorId(value === 'all' ? '' : value);
                  setPage(1);
                }}
              >
                <SelectTrigger className="h-8 w-full" aria-label="Person">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Everyone</SelectItem>
                  {data.actors.map((actor) => (
                    <SelectItem key={actor.id} value={actor.id}>
                      {actor.name ?? 'Unknown'}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <div className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
              Date
              <DateRangeField
                value={range}
                pastOnly
                title="Activity date range"
                description="Show actions in this period (IST)."
                placeholder="Any date"
                className="h-8 px-2.5 text-[10px]"
                aria-label="Activity date range"
                onApply={(next) => {
                  setRange(next);
                  setPage(1);
                }}
              />
            </div>
          </div>
        </CardContent>
      </Card>
      <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
        <CardContent className="p-0">
          {data.rows.length === 0 ? (
            <div className="m-4 rounded-md border border-dashed p-10 text-center text-sm text-muted-foreground">
              No activity matches these filters.
            </div>
          ) : (
            <div className={cn('overflow-x-auto', query.isFetching && 'opacity-70')}>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>When</TableHead>
                    <TableHead>Who</TableHead>
                    <TableHead>What</TableHead>
                    <TableHead>Details</TableHead>
                    <TableHead>Branch</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.rows.map((row) => (
                    <TableRow key={row.id}>
                      <TableCell className="whitespace-nowrap text-xs">
                        {new Date(row.created_at).toLocaleString('en-IN', {
                          day: '2-digit',
                          month: 'short',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </TableCell>
                      <TableCell className="text-heading">{row.actor_name ?? 'System'}</TableCell>
                      <TableCell>
                        <span className="block">{actionLabel(row.action)}</span>
                        <Badge variant={areaVariant[row.area] ?? 'secondary'} className="mt-1">
                          {areaLabels[row.area as Area] ?? row.area}
                        </Badge>
                      </TableCell>
                      <TableCell
                        className="max-w-80 truncate text-xs text-muted-foreground"
                        title={details(row.metadata)}
                      >
                        {details(row.metadata) || '—'}
                      </TableCell>
                      <TableCell className="text-xs">{row.branch_name ?? '—'}</TableCell>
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
            hasNextPage={page * pageSize < data.total}
            onPageChange={setPage}
            onPageSizeChange={(size) => {
              setPageSize(size);
              setPage(1);
            }}
          />
        </CardContent>
      </Card>
    </PageShell>
  );
}
