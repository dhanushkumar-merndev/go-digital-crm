'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  CarFront,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  Layers,
  PackageCheck,
  Route,
  Truck,
} from 'lucide-react';
import { Fragment, useState } from 'react';
import { CatalogThumbnail } from '@/components/shared/catalog-thumbnail';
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
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import { resolveEntityImageUrl, useCatalogCoverUrls } from '@/lib/media-urls';
import { cn } from '@/lib/utils';
import { fallbackVehicleImage } from '@/lib/vehicle-image';
import type { InventoryBranch } from './inventory-api';
import { fetchModelSummary } from './inventory-model-summary-api';

/** Count cell: zero is muted so the numbers that matter stand out. */
function Num({ value, tone }: { value: number; tone?: string }) {
  return (
    <span className={cn('tabular-nums', value === 0 ? 'text-muted-foreground/60' : tone)}>
      {value}
    </span>
  );
}

/**
 * Vehicle Inventory → By model: every model and how many cars it has in each state,
 * expandable to variant and colour.
 */
export function InventoryModelSummary({
  queryScope,
  branches,
}: {
  queryScope: readonly unknown[];
  branches: InventoryBranch[];
}) {
  const [branchId, setBranchId] = useState('');
  const [searchText, setSearchText] = useState('');
  const search = useDebouncedValue(searchText, 300);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const summary = useQuery({
    queryKey: ['inventory-model-summary', ...queryScope, branchId, search],
    queryFn: ({ signal }) => fetchModelSummary({ branchId, search }, signal),
    placeholderData: keepPreviousData,
  });
  const covers = useCatalogCoverUrls(
    (summary.data?.models ?? []).map((model) => model.cover_image_id),
  ).data;
  if (summary.isPending) return <Skeleton className="h-96 rounded-xl" />;
  if (summary.isError || !summary.data)
    return (
      <ErrorState
        title="Model counts could not be loaded"
        reference="GDM-INVENTORY-MODELS"
        onRetry={() => void summary.refetch()}
      />
    );
  const { models, totals } = summary.data;
  const toggle = (id: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  return (
    <div className="space-y-5">
      <KpiGrid
        metrics={[
          {
            label: 'Models',
            value: String(totals.models),
            helper: `${models.filter((model) => model.in_stock > 0).length} with cars in stock`,
            icon: Layers,
            tone: 'bg-slate-100 text-slate-700',
          },
          {
            label: 'In stock',
            value: String(totals.in_stock),
            helper: 'Sales cars, not delivered',
            icon: CarFront,
            tone: 'bg-blue-50 text-blue-700',
          },
          {
            label: 'Available',
            value: String(totals.available),
            helper: 'Free to allocate',
            icon: PackageCheck,
            tone: 'bg-emerald-50 text-emerald-700',
          },
          {
            label: 'Bookings waiting',
            value: String(totals.bookings_waiting),
            helper: `${totals.short_models} model(s) short of cars`,
            icon: ClipboardList,
            tone: totals.short_models ? 'bg-rose-50 text-rose-700' : 'bg-amber-50 text-amber-700',
          },
          {
            label: 'On order',
            value: String(totals.on_order),
            helper: 'Still due from open orders',
            icon: Truck,
            tone: 'bg-cyan-50 text-cyan-700',
          },
          {
            label: 'Demo fleet',
            value: String(totals.demo_fleet),
            helper: 'Test-drive cars in service',
            icon: Route,
            tone: 'bg-violet-50 text-violet-700',
          },
        ]}
      />
      <Card className="sales-consultant-list-card border-slate-200/90 shadow-none">
        <CardContent className="p-4">
          <div className="grid grid-cols-1 items-end gap-2.5 sm:grid-cols-[2fr_1fr_auto]">
            <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
              Search
              <Input
                className="h-8 bg-white text-[10px]"
                placeholder="Model or brand"
                value={searchText}
                onChange={(event) => setSearchText(event.target.value)}
              />
            </label>
            <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
              Branch
              <Select
                value={branchId || 'all'}
                onValueChange={(value) => setBranchId(value === 'all' ? '' : value)}
              >
                <SelectTrigger className="h-8 w-full" aria-label="Branch">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All my branches</SelectItem>
                  {branches.map((branch) => (
                    <SelectItem key={branch.id} value={branch.id}>
                      {branch.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <Button
              variant="ghost"
              size="sm"
              className="h-8"
              disabled={!searchText && !branchId}
              onClick={() => {
                setSearchText('');
                setBranchId('');
              }}
            >
              Clear
            </Button>
          </div>
        </CardContent>
      </Card>
      <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
        <CardContent className="p-0">
          <div className={cn('overflow-x-auto', summary.isFetching && 'opacity-70')}>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="uppercase">Model</TableHead>
                  <TableHead className="text-right uppercase">In stock</TableHead>
                  <TableHead className="text-right uppercase">Available</TableHead>
                  <TableHead className="text-right uppercase">Allocated</TableHead>
                  <TableHead className="text-right uppercase">Ready</TableHead>
                  <TableHead className="text-right uppercase">Arriving</TableHead>
                  <TableHead className="text-right uppercase">On order</TableHead>
                  <TableHead className="text-right uppercase">Demo fleet</TableHead>
                  <TableHead className="text-right uppercase">Bookings waiting</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {models.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={9} className="py-10 text-center text-muted-foreground">
                      No model matches this search.
                    </TableCell>
                  </TableRow>
                ) : (
                  models.map((model) => {
                    const expanded = open.has(model.id);
                    const short = model.bookings_waiting > model.available;
                    return (
                      <Fragment key={model.id}>
                        <TableRow
                          className="cursor-pointer"
                          onClick={() => model.variants.length > 0 && toggle(model.id)}
                        >
                          <TableCell>
                            <div className="flex items-center gap-2.5">
                              {model.variants.length > 0 ? (
                                expanded ? (
                                  <ChevronDown className="size-4 text-muted-foreground" />
                                ) : (
                                  <ChevronRight className="size-4 text-muted-foreground" />
                                )
                              ) : (
                                <span className="size-4" />
                              )}
                              <CatalogThumbnail
                                src={resolveEntityImageUrl({
                                  coverImageId: model.cover_image_id,
                                  coverUrls: covers,
                                  fallback: fallbackVehicleImage(model.name),
                                })}
                                alt={`${model.brand_name} ${model.name}`}
                                size="sm"
                              />
                              <div>
                                <p className="font-medium text-heading">
                                  {model.brand_name} {model.name}
                                </p>
                                <p className="text-xs text-muted-foreground">
                                  {model.variants.length} variant / colour
                                  {model.variants.length === 1 ? '' : 's'} in stock
                                </p>
                              </div>
                            </div>
                          </TableCell>
                          <TableCell className="text-right font-semibold">
                            <Num value={model.in_stock} />
                          </TableCell>
                          <TableCell className="text-right">
                            <Num value={model.available} tone="text-emerald-700" />
                          </TableCell>
                          <TableCell className="text-right">
                            <Num value={model.allocated} />
                          </TableCell>
                          <TableCell className="text-right">
                            <Num value={model.ready} />
                          </TableCell>
                          <TableCell className="text-right">
                            <Num value={model.incoming} />
                          </TableCell>
                          <TableCell className="text-right">
                            <Num value={model.on_order} />
                          </TableCell>
                          <TableCell className="text-right">
                            <Num value={model.demo_fleet} />
                          </TableCell>
                          <TableCell className="text-right">
                            {short ? (
                              <Badge variant="destructive">
                                {model.bookings_waiting} · short{' '}
                                {model.bookings_waiting - model.available}
                              </Badge>
                            ) : (
                              <Num value={model.bookings_waiting} />
                            )}
                          </TableCell>
                        </TableRow>
                        {expanded
                          ? model.variants.map((variant) => (
                              <TableRow
                                key={`${variant.variant}-${variant.color}`}
                                className="bg-slate-50/60 text-xs"
                              >
                                <TableCell className="pl-[4.5rem]">
                                  {variant.variant} ·{' '}
                                  <span className="text-muted-foreground">{variant.color}</span>
                                </TableCell>
                                <TableCell className="text-right">
                                  <Num value={variant.in_stock} />
                                </TableCell>
                                <TableCell className="text-right">
                                  <Num value={variant.available} tone="text-emerald-700" />
                                </TableCell>
                                <TableCell className="text-right">
                                  <Num value={variant.allocated} />
                                </TableCell>
                                <TableCell className="text-right">
                                  <Num value={variant.ready} />
                                </TableCell>
                                <TableCell className="text-right">
                                  <Num value={variant.incoming} />
                                </TableCell>
                                <TableCell colSpan={3} />
                              </TableRow>
                            ))
                          : null}
                      </Fragment>
                    );
                  })
                )}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
