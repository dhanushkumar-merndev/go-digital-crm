'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowLeftRight,
  ArrowRight,
  BookmarkCheck,
  Building2,
  CarFront,
  CheckCircle2,
  CircleAlert,
  Clock3,
  RotateCcw,
  X,
} from 'lucide-react';
import Link from 'next/link';
import { useMemo, useRef, useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { CatalogThumbnail } from '@/components/shared/catalog-thumbnail';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { StatusBadge } from '@/components/shared/status-badge';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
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
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import type { Metric } from '@/lib/domain';
import { formatCompactCurrency, formatDate } from '@/lib/format';
import { cn } from '@/lib/utils';
import { resolveEntityImageUrl, useCatalogCoverUrls, useObjectImageUrls } from '@/lib/media-urls';
import { fallbackVehicleImage } from '@/lib/vehicle-image';
import { AllocateForBookingDialog } from './allocate-for-booking-dialog';
import {
  fetchInventoryInsights,
  type InventoryDashboard,
  type InventoryInsights,
  type InventoryModelShowcase,
  type WaitingBooking,
} from './inventory-api';
import {
  FleetTab,
  NeedsActionNow,
  OrdersCard,
  RequestsTab,
  WorkState,
  useInventoryDashboardWork,
} from './inventory-dashboard-work';

const branchChartSeries: [string, string] = ['Active stock', 'Available now'];
/** Age bands, young to old: the same colours as the share bars in the table beside the chart. */
const ageingBandColor: Record<string, string> = {
  '0-30': '#10b981',
  '31-60': '#f59e0b',
  '61-90': '#f97316',
  '90+': '#e11d48',
};
type DashTab = 'requests' | 'waiting' | 'ageing' | 'pipeline' | 'fleet';
const stageFunnelColors = ['#10b981', '#2563eb', '#06b6d4', '#8b5cf6', '#f59e0b', '#ef4444'];

const daysAgo = (value: string, now: number) =>
  Math.max(0, Math.floor((now - new Date(value).getTime()) / 86_400_000));

function deliveryLabel(row: WaitingBooking) {
  if (row.days_to_delivery === null) return { text: 'No date', tone: 'text-muted-foreground' };
  if (row.days_to_delivery < 0)
    return { text: `${-row.days_to_delivery}d overdue`, tone: 'font-semibold text-rose-700' };
  if (row.days_to_delivery <= 7)
    return { text: `In ${row.days_to_delivery}d`, tone: 'font-semibold text-amber-700' };
  return { text: `In ${row.days_to_delivery}d`, tone: 'text-muted-foreground' };
}

function StockMatch({ row }: { row: WaitingBooking }) {
  if (!row.vehicle)
    return <span className="text-xs text-muted-foreground">Variant not recorded</span>;
  if (row.free_here) return <Badge variant="success">{row.free_here} free here</Badge>;
  if (row.free_elsewhere)
    return <Badge variant="info">{row.free_elsewhere} in another branch</Badge>;
  if (row.on_the_way) return <Badge variant="warning">{row.on_the_way} on the way</Badge>;
  return <Badge variant="destructive">No stock</Badge>;
}

type WaitingFilter =
  | 'all'
  | 'can_allocate_now'
  | 'free_elsewhere'
  | 'on_the_way_only'
  | 'no_stock'
  | 'due_7_days'
  | 'overdue'
  | 'no_variant';

function matchesWaitingFilter(row: WaitingBooking, filter: WaitingFilter) {
  switch (filter) {
    case 'all':
      return true;
    case 'can_allocate_now':
      return Boolean(row.vehicle && row.free_here > 0);
    case 'free_elsewhere':
      return Boolean(row.vehicle && row.free_here === 0 && row.free_elsewhere > 0);
    case 'on_the_way_only':
      return Boolean(
        row.vehicle && row.free_here === 0 && row.free_elsewhere === 0 && row.on_the_way > 0,
      );
    case 'no_stock':
      return Boolean(
        row.vehicle && row.free_here === 0 && row.free_elsewhere === 0 && row.on_the_way === 0,
      );
    case 'due_7_days':
      return (
        row.days_to_delivery !== null && row.days_to_delivery >= 0 && row.days_to_delivery <= 7
      );
    case 'overdue':
      return row.days_to_delivery !== null && row.days_to_delivery < 0;
    case 'no_variant':
      return !row.vehicle;
  }
}

/**
 * Inventory dashboard (AGENTS.md §54.7 §9): morning operations cockpit combining KPIs,
 * visual fleet mix + stage funnel charts, vehicle-photo model showcase cards, interactive
 * allocation queue, shortages/surplus, ageing visual breakdown, and pipeline feeds.
 */
export function InventoryDashboardView({
  data,
  role,
  scopeKey,
  canAllocate,
}: {
  data: InventoryDashboard;
  role: string;
  scopeKey: readonly unknown[];
  canAllocate: boolean;
}) {
  const [branchId, setBranchId] = useState<string | null>(null);
  const [allocating, setAllocating] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<DashTab>('requests');
  const [chartView, setChartView] = useState<'mix' | 'branches'>('mix');
  const [showAllModels, setShowAllModels] = useState(false);
  const tabsSectionRef = useRef<HTMLDivElement>(null);
  const insights = useQuery({
    queryKey: ['inventory-insights', ...scopeKey, branchId],
    queryFn: ({ signal }) => fetchInventoryInsights(branchId, signal),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
  const info = insights.data;
  const work = useInventoryDashboardWork(branchId, scopeKey);
  const now = insights.dataUpdatedAt;

  const openOpsTab = (tab: DashTab) => {
    setActiveTab(tab);
    window.requestAnimationFrame(() => {
      tabsSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  };

  const modelShowcase: InventoryModelShowcase[] = useMemo(
    () =>
      data.model_showcase.length
        ? data.model_showcase
        : data.model_distribution.map((m) => ({
            name: m.name,
            brand_name: null,
            total: m.value,
            available: 0,
            allocated: 0,
            pipeline: 0,
            cover_image_id: null,
          })),
    [data.model_showcase, data.model_distribution],
  );

  const pipelineFunnelData = useMemo(
    () =>
      data.pipeline_breakdown.length
        ? data.pipeline_breakdown
        : [
            { name: 'Available', value: data.kpis.available },
            { name: 'Allocated', value: data.kpis.allocated + data.kpis.reserved },
            { name: 'Ready', value: data.kpis.ready_for_delivery },
            { name: 'Incoming', value: data.attention.incoming },
            { name: 'In transit', value: data.kpis.in_transit },
            { name: 'On hold', value: data.attention.on_hold },
          ],
    [data],
  );

  // Batch-resolve real vehicle photos (unit uploads + linked catalog covers).
  const coverIds = useMemo(() => {
    const ids: Array<string | null | undefined> = modelShowcase.map((m) => m.cover_image_id);
    if (info) {
      for (const row of info.waiting) ids.push(row.cover_image_id);
      for (const unit of info.ageing.oldest) ids.push(unit.cover_image_id);
      for (const unit of info.pipeline.incoming) ids.push(unit.cover_image_id);
      for (const unit of info.pipeline.in_transit) ids.push(unit.cover_image_id);
      for (const unit of info.pipeline.on_hold) ids.push(unit.cover_image_id);
    }
    return ids;
  }, [modelShowcase, info]);

  const objectFileIds = useMemo(() => {
    if (!info) return [];
    const ids: Array<string | null | undefined> = [];
    for (const unit of info.ageing.oldest) ids.push(unit.photo_object_file_id);
    for (const unit of info.pipeline.incoming) ids.push(unit.photo_object_file_id);
    for (const unit of info.pipeline.in_transit) ids.push(unit.photo_object_file_id);
    for (const unit of info.pipeline.on_hold) ids.push(unit.photo_object_file_id);
    return ids;
  }, [info]);

  const coverUrlsQuery = useCatalogCoverUrls(coverIds);
  const objectUrlsQuery = useObjectImageUrls(objectFileIds);
  const coverUrls = coverUrlsQuery.data;
  const objectUrls = objectUrlsQuery.data;

  const waitingTotal = info?.waiting_summary.total ?? data.attention.allocation_pending;
  const canAllocateNow = info?.waiting_summary.can_allocate_now ?? 0;
  const ageing60Bands = info?.ageing.bands.filter(
    (band) => band.band === '61-90' || band.band === '90+',
  );
  const unsold60 = ageing60Bands
    ? ageing60Bands.reduce((sum, band) => sum + band.units, 0)
    : data.kpis.ageing_stock;
  const unsold60Value = ageing60Bands
    ? ageing60Bands.reduce((sum, band) => sum + band.value, 0)
    : 0;
  const shortCount = info?.shortages.length ?? data.kpis.low_stock_models;
  const shareOfStock = (count: number) =>
    data.kpis.total_stock ? Math.round((count / data.kpis.total_stock) * 100) : 0;
  const pipelineTotal =
    (info?.pipeline.incoming_total ?? data.attention.incoming) +
    (info?.pipeline.in_transit_total ?? data.kpis.in_transit) +
    (info?.pipeline.on_hold_total ?? data.attention.on_hold);
  const visibleModels = showAllModels ? modelShowcase : modelShowcase.slice(0, 8);

  const metrics: Metric[] = [
    {
      label: 'Waiting for a car',
      value: waitingTotal.toLocaleString('en-IN'),
      icon: Clock3,
      tone: waitingTotal > 0 ? 'amber' : 'emerald',
      helper: info
        ? canAllocateNow > 0
          ? `${canAllocateNow} can be allocated now`
          : waitingTotal > 0
            ? 'Needs transfer or stock order'
            : 'All bookings covered'
        : 'Bookings waiting on stock',
      href: `/${role}/stock-allocation`,
    },
    {
      label: 'Available for sale',
      value: data.kpis.available.toLocaleString('en-IN'),
      icon: CarFront,
      tone: 'emerald',
      helper: `${shareOfStock(data.kpis.available)}% of ${data.kpis.total_stock.toLocaleString('en-IN')} active units${
        data.kpis.stock_value
          ? ` · stock worth ${formatCompactCurrency(data.kpis.stock_value)}${data.kpis.stock_value_has_costs ? '' : ' (list price)'}`
          : ''
      }`,
      href: `/${role}/vehicle-inventory?status=available`,
    },
    {
      label: 'Allocated & ready',
      value: (data.kpis.allocated + data.kpis.reserved).toLocaleString('en-IN'),
      icon: BookmarkCheck,
      tone: 'blue',
      helper: `${data.kpis.ready_for_delivery.toLocaleString('en-IN')} ready for delivery`,
      href: `/${role}/vehicle-inventory?status=ready-for-delivery`,
    },
    {
      label: 'Need attention',
      value: (unsold60 + shortCount).toLocaleString('en-IN'),
      icon: AlertTriangle,
      tone: unsold60 + shortCount > 0 ? 'rose' : 'emerald',
      helper:
        unsold60Value > 0
          ? `${unsold60} unsold 60+d (${formatCompactCurrency(unsold60Value)}) · ${shortCount} short`
          : `${unsold60} unsold 60+d · ${shortCount} variants short`,
      href: `/${role}/stock-ageing?age=61-90`,
    },
  ];

  const selectedBranchName = branchId
    ? info?.branches.find((b) => b.id === branchId)?.name
    : undefined;

  return (
    <div className="space-y-5 pb-8">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200/90 bg-white px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-blue-50 text-blue-600">
            <Building2 className="size-4" />
          </span>
          {info && info.branches.length > 1 ? (
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-heading-soft">Branch scope</span>
              <Select
                value={branchId ?? 'all'}
                onValueChange={(value) => setBranchId(value === 'all' ? null : value)}
              >
                <SelectTrigger className="h-8 w-56 bg-white text-xs" aria-label="Branch">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All my branches ({info.branches.length})</SelectItem>
                  {info.branches.map((branch) => (
                    <SelectItem key={branch.id} value={branch.id}>
                      {branch.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : (
            <div className="text-xs">
              <span className="font-semibold text-heading">
                {selectedBranchName ?? info?.branches[0]?.name ?? 'Assigned branch scope'}
              </span>
              <span className="ml-2 text-muted-foreground">
                Live yard &amp; allocation overview
              </span>
            </div>
          )}
        </div>
        {info ? <TodayCompactBar info={info} role={role} /> : null}
      </div>

      <KpiGrid metrics={metrics} />

      {info?.duplicate_variants.length ? (
        <Alert className="border-amber-200 bg-amber-50/70 text-amber-950">
          <AlertTriangle className="size-4 text-amber-700" />
          <AlertTitle>Same variant listed twice in the catalog</AlertTitle>
          <AlertDescription className="text-amber-900">
            {info.duplicate_variants
              .map(
                (dup) =>
                  `${dup.vehicle} (${dup.copies} copies: ${dup.waiting} bookings waiting, ${dup.free} cars free)`,
              )
              .join('; ')}
            . Bookings and cars can sit on different copies, so they never match. Ask the catalog
            owner (Client Admin or System Administrator) to merge them.
          </AlertDescription>
        </Alert>
      ) : null}

      <NeedsActionNow
        work={work.data}
        role={role}
        unsold90={info?.ageing.bands.find((band) => band.band === '90+')?.units ?? 0}
        shortVariants={info?.shortages.length ?? 0}
      />

      {/* Main 12-col cockpit: Graphical charts on the left, urgent bookings with photos on the right */}
      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="Stock overview"
          description={
            chartView === 'mix'
              ? 'Where active vehicles sit in the yard and which models make up the fleet.'
              : 'All active units compared with free stock across accessible showrooms.'
          }
          className="xl:col-span-7"
          action={
            data.branch_distribution.length > 1 ? (
              <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 text-xs">
                {(
                  [
                    ['mix', 'Funnel & models'],
                    ['branches', 'By branch'],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setChartView(key)}
                    className={cn(
                      'rounded-md px-2.5 py-1 font-medium transition-colors',
                      chartView === key
                        ? 'bg-white text-heading shadow-xs'
                        : 'text-muted-foreground hover:text-heading',
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>
            ) : undefined
          }
        >
          {chartView === 'branches' && data.branch_distribution.length > 1 ? (
            <EChart
              kind="bar"
              data={data.branch_distribution}
              seriesNames={branchChartSeries}
              colors={['#2563eb', '#14b8a6']}
              className="h-[260px]"
            />
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              <div className="rounded-lg border border-slate-100 bg-slate-50/40 p-3">
                <p className="mb-2 text-xs font-semibold text-heading">Stock stages</p>
                {data.kpis.total_stock > 0 ? (
                  <EChart
                    kind="funnel"
                    funnelMode="staged"
                    funnelStages={6}
                    data={pipelineFunnelData}
                    colors={stageFunnelColors}
                    className="h-[270px]"
                  />
                ) : (
                  <EmptyState bare title="No vehicles in stock" />
                )}
              </div>
              <div className="rounded-lg border border-slate-100 bg-slate-50/40 p-3">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <p className="text-xs font-semibold text-heading">Stock mix by model</p>
                  <Link
                    href={`/${role}/vehicle-inventory?view=models`}
                    className="text-xs font-medium text-primary hover:underline"
                  >
                    All models and counts
                  </Link>
                </div>
                {data.model_distribution.length ? (
                  <div className="flex items-center gap-3">
                    <EChart
                      kind="donut"
                      hideLegend
                      data={data.model_distribution}
                      className="h-[270px] w-[48%] shrink-0"
                    />
                    <ChartLegend
                      showShare
                      rows={data.model_distribution.map((model, index) => ({
                        name: model.name,
                        value: model.value,
                        color: donutPalette[index % donutPalette.length] ?? '#64748b',
                      }))}
                    />
                  </div>
                ) : (
                  <EmptyState
                    bare
                    title="No active stock"
                    description="Intake a vehicle to see the model mix."
                  />
                )}
              </div>
            </div>
          )}
        </SectionCard>

        <SectionCard
          title={`Needs a car · ${waitingTotal}`}
          description="Urgent customer bookings first — pick a matching car straight from here."
          className="xl:col-span-5"
          flush
          action={
            <button
              type="button"
              onClick={() => openOpsTab('waiting')}
              className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:underline"
            >
              View queue <ArrowRight className="size-3.5" />
            </button>
          }
        >
          {insights.isPending ? (
            <div className="space-y-2 p-4">
              <Skeleton className="h-14 w-full" />
              <Skeleton className="h-14 w-full" />
              <Skeleton className="h-14 w-full" />
            </div>
          ) : info?.waiting.length ? (
            <ul className="divide-y">
              {info.waiting.slice(0, 5).map((row) => {
                const delivery = deliveryLabel(row);
                const thumb = resolveEntityImageUrl({
                  coverImageId: row.cover_image_id,
                  coverUrls,
                  fallback: fallbackVehicleImage(row.vehicle ?? ''),
                });
                return (
                  <li key={row.id} className="flex items-center gap-3 px-4 py-2.5 text-sm">
                    <CatalogThumbnail src={thumb} alt={row.vehicle ?? 'Vehicle'} size="sm" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-semibold text-heading">
                          {row.booking_number}
                        </span>
                        <span className={cn('text-[11px]', delivery.tone)}>{delivery.text}</span>
                      </div>
                      <p className="truncate text-xs text-muted-foreground">
                        {row.customer_name ?? 'Customer'} · {row.vehicle ?? 'Variant not set'}
                        {row.color ? ` · ${row.color}` : ''}
                      </p>
                      <div className="mt-1">
                        <StockMatch row={row} />
                      </div>
                    </div>
                    {canAllocate && row.vehicle && (row.free_here || row.free_elsewhere) ? (
                      <Button
                        size="sm"
                        className="h-7 shrink-0 px-2.5 text-xs"
                        variant={row.free_here ? 'default' : 'outline'}
                        onClick={() => setAllocating(row.id)}
                      >
                        {row.free_here ? 'Pick a car' : 'See cars'}
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className="p-6">
              <EmptyState
                bare
                title="All bookings covered"
                description="Every confirmed booking currently has a car assigned."
              />
            </div>
          )}
        </SectionCard>
      </div>

      {/* Model Visual Showcase with vehicle photos & visual stock health bars */}
      {modelShowcase.length ? (
        <SectionCard
          title="Fleet gallery by model"
          description="Quick visual stock health per model. Click any card to open its units."
          action={
            <div className="flex items-center gap-3">
              {modelShowcase.length > 8 ? (
                <button
                  type="button"
                  onClick={() => setShowAllModels((prev) => !prev)}
                  className="text-xs font-medium text-blue-600 hover:underline"
                >
                  {showAllModels ? 'Show top 8' : `Show all ${modelShowcase.length}`}
                </button>
              ) : null}
              <Link
                href={`/${role}/vehicle-inventory`}
                className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:underline"
              >
                All vehicles <ArrowRight className="size-3.5" />
              </Link>
            </div>
          }
        >
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {visibleModels.map((model) => {
              const src = resolveEntityImageUrl({
                coverImageId: model.cover_image_id,
                coverUrls,
                fallback: fallbackVehicleImage(model.name),
              });
              const denom = Math.max(1, model.total);
              const availPct = Math.round((model.available / denom) * 100);
              const allocPct = Math.round((model.allocated / denom) * 100);
              const pipePct = Math.max(0, 100 - availPct - allocPct);
              return (
                <Link
                  key={model.name}
                  href={`/${role}/vehicle-inventory?search=${encodeURIComponent(model.name)}`}
                  className="group flex flex-col gap-3 rounded-xl border border-slate-200/90 bg-white p-3 transition-all hover:-translate-y-0.5 hover:border-blue-200 hover:shadow-sm"
                >
                  <div className="flex items-center gap-3">
                    <CatalogThumbnail src={src} alt={model.name} size="lg" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-semibold text-heading group-hover:text-blue-700">
                        {model.name}
                      </p>
                      <p className="truncate text-[11px] text-muted-foreground">
                        {model.brand_name ?? 'Vehicle line'}
                      </p>
                      <div className="mt-1 flex items-center gap-1.5">
                        <Badge variant="outline" className="px-1.5 py-0 text-[10px] tabular-nums">
                          {model.total} units
                        </Badge>
                        {model.available > 0 ? (
                          <Badge variant="success" className="px-1.5 py-0 text-[10px] tabular-nums">
                            {model.available} free
                          </Badge>
                        ) : (
                          <Badge variant="warning" className="px-1.5 py-0 text-[10px]">
                            0 free
                          </Badge>
                        )}
                      </div>
                    </div>
                  </div>
                  {model.available + model.allocated + model.pipeline > 0 ? (
                    <div className="space-y-1">
                      <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
                        {availPct > 0 ? (
                          <div
                            style={{ width: `${availPct}%` }}
                            className="h-full bg-emerald-500"
                          />
                        ) : null}
                        {allocPct > 0 ? (
                          <div style={{ width: `${allocPct}%` }} className="h-full bg-blue-500" />
                        ) : null}
                        {pipePct > 0 ? (
                          <div style={{ width: `${pipePct}%` }} className="h-full bg-amber-400" />
                        ) : null}
                      </div>
                      <p className="flex justify-between text-[10px] text-muted-foreground tabular-nums">
                        <span>{model.available} free</span>
                        <span>{model.allocated} alloc</span>
                        <span>{model.pipeline} pipeline</span>
                      </p>
                    </div>
                  ) : null}
                </Link>
              );
            })}
          </div>
        </SectionCard>
      ) : null}

      {/* Focused operational workspace tabs — avoids an overwhelming stack of 15 boxes */}
      <div ref={tabsSectionRef} className="scroll-mt-4">
        <div className="space-y-4">
          <UnderlineTabs
            ariaLabel="Inventory work"
            value={activeTab}
            onValueChange={setActiveTab}
            tabs={[
              { value: 'requests', label: 'Requests & team', count: work.data?.requests.unclaimed },
              { value: 'waiting', label: 'Waiting & shortages', count: waitingTotal },
              { value: 'ageing', label: 'Unsold ageing', count: unsold60 },
              {
                value: 'pipeline',
                label: 'Incoming & orders',
                count: pipelineTotal + (work.data?.orders.open_orders ?? 0),
              },
              { value: 'fleet', label: 'Test-drive fleet', count: work.data?.fleet.total },
            ]}
          />

          {activeTab === 'requests' ? (
            <WorkState work={work}>{(data) => <RequestsTab data={data} role={role} />}</WorkState>
          ) : null}

          {activeTab === 'waiting' ? (
            <div className="space-y-5">
              {insights.isPending ? (
                <div className="space-y-4">
                  <Skeleton className="h-64 w-full rounded-xl" />
                  <div className="grid gap-5 xl:grid-cols-2">
                    <Skeleton className="h-56 w-full rounded-xl" />
                    <Skeleton className="h-56 w-full rounded-xl" />
                  </div>
                </div>
              ) : insights.isError || !info ? (
                <ErrorState
                  title="Waiting bookings and shortages could not be loaded"
                  description="The KPIs and charts above are still current. Retry to load waiting bookings and shortages."
                  onRetry={() => void insights.refetch()}
                />
              ) : (
                <>
                  <WaitingCard
                    info={info}
                    role={role}
                    canAllocate={canAllocate}
                    coverUrls={coverUrls}
                    onAllocate={setAllocating}
                  />
                  <div className="grid gap-5 xl:grid-cols-2">
                    <SectionCard
                      title="Short of cars"
                      description="Variants with more bookings waiting than free cars. Order or transfer these first."
                      flush
                    >
                      {info.shortages.length ? (
                        <div className="overflow-x-auto">
                          <Table className="[&_th]:px-3 [&_td]:px-3 [&_th:first-child]:pl-4 [&_td:first-child]:pl-4 [&_th:last-child]:pr-4 [&_td:last-child]:pr-4">
                            <TableHeader>
                              <TableRow className="hover:bg-transparent">
                                <TableHead className="uppercase">Variant</TableHead>
                                <TableHead className="text-right uppercase">Waiting</TableHead>
                                <TableHead className="text-right uppercase">Free</TableHead>
                                <TableHead className="text-right uppercase">Coming</TableHead>
                                <TableHead className="text-right uppercase">Shortfall</TableHead>
                              </TableRow>
                            </TableHeader>
                            <TableBody>
                              {info.shortages.map((row) => (
                                <TableRow key={row.variant_id}>
                                  <TableCell>
                                    <div className="flex items-center gap-2.5">
                                      <CatalogThumbnail
                                        src={fallbackVehicleImage(row.vehicle)}
                                        alt={row.vehicle}
                                        size="sm"
                                      />
                                      <span className="font-medium text-heading">
                                        {row.vehicle}
                                      </span>
                                    </div>
                                  </TableCell>
                                  <TableCell className="text-right tabular-nums">
                                    {row.waiting}
                                  </TableCell>
                                  <TableCell className="text-right tabular-nums">
                                    {row.free}
                                  </TableCell>
                                  <TableCell className="text-right tabular-nums">
                                    {row.incoming}
                                  </TableCell>
                                  <TableCell className="text-right">
                                    {row.short_by > 0 ? (
                                      <Badge variant="destructive" className="tabular-nums">
                                        -{row.short_by} short
                                      </Badge>
                                    ) : (
                                      <Badge variant="warning">Covered incoming</Badge>
                                    )}
                                  </TableCell>
                                </TableRow>
                              ))}
                            </TableBody>
                          </Table>
                        </div>
                      ) : (
                        <div className="p-4">
                          <EmptyState
                            bare
                            title="No shortages"
                            description="Every booked variant has enough free cars."
                          />
                        </div>
                      )}
                    </SectionCard>

                    <SectionCard
                      title="Free cars nobody booked"
                      description="Stock to push to sales: free cars beyond the bookings waiting for them."
                      flush
                    >
                      {info.surplus.length ? (
                        <div className="overflow-x-auto">
                          <Table className="[&_th]:px-3 [&_td]:px-3 [&_th:first-child]:pl-4 [&_td:first-child]:pl-4 [&_th:last-child]:pr-4 [&_td:last-child]:pr-4">
                            <TableHeader>
                              <TableRow className="hover:bg-transparent">
                                <TableHead className="uppercase">Variant</TableHead>
                                <TableHead className="text-right uppercase">Free</TableHead>
                                <TableHead className="text-right uppercase">Waiting</TableHead>
                                <TableHead className="text-right uppercase">Surplus</TableHead>
                              </TableRow>
                            </TableHeader>
                            <TableBody>
                              {info.surplus.map((row) => (
                                <TableRow key={row.variant_id}>
                                  <TableCell>
                                    <div className="flex items-center gap-2.5">
                                      <CatalogThumbnail
                                        src={fallbackVehicleImage(row.vehicle)}
                                        alt={row.vehicle}
                                        size="sm"
                                      />
                                      <span className="font-medium text-heading">
                                        {row.vehicle}
                                      </span>
                                    </div>
                                  </TableCell>
                                  <TableCell className="text-right tabular-nums">
                                    {row.free}
                                  </TableCell>
                                  <TableCell className="text-right tabular-nums">
                                    {row.waiting}
                                  </TableCell>
                                  <TableCell className="text-right">
                                    <Badge variant="success" className="tabular-nums">
                                      +{row.free - row.waiting} free
                                    </Badge>
                                  </TableCell>
                                </TableRow>
                              ))}
                            </TableBody>
                          </Table>
                        </div>
                      ) : (
                        <div className="p-4">
                          <EmptyState
                            bare
                            title="No unbooked stock"
                            description="All free cars are matched to existing bookings."
                          />
                        </div>
                      )}
                    </SectionCard>
                  </div>
                </>
              )}
            </div>
          ) : null}

          {activeTab === 'ageing' ? (
            <div className="space-y-5">
              {insights.isPending ? (
                <Skeleton className="h-72 w-full rounded-xl" />
              ) : insights.isError || !info ? (
                <ErrorState
                  title="Unsold ageing details could not be loaded"
                  description="Retry to load the ageing breakdown."
                  onRetry={() => void insights.refetch()}
                />
              ) : (
                <AgeingCard info={info} role={role} coverUrls={coverUrls} objectUrls={objectUrls} />
              )}
            </div>
          ) : null}

          {activeTab === 'pipeline' ? (
            <div className="space-y-5">
              <WorkState work={work}>
                {(data) => <OrdersCard orders={data.orders} role={role} />}
              </WorkState>
              {insights.isPending ? (
                <Skeleton className="h-64 w-full rounded-xl" />
              ) : insights.isError || !info ? (
                <ErrorState
                  title="Incoming and transit vehicles could not be loaded"
                  description="Retry to load incoming, in-transit, and on-hold units."
                  onRetry={() => void insights.refetch()}
                />
              ) : (
                <div className="grid gap-5 xl:grid-cols-3">
                  <PipelineList
                    title="Incoming"
                    description="Ordered cars not yet received. Receive them in Vehicle Inventory."
                    total={info.pipeline.incoming_total}
                    rows={info.pipeline.incoming.map((unit) => ({
                      id: unit.id,
                      vin: unit.vin,
                      line: `${unit.vehicle}${unit.color ? ` · ${unit.color}` : ''}`,
                      meta: `${unit.branch ?? ''} · ordered ${daysAgo(unit.since, now)}d ago`,
                      late: daysAgo(unit.since, now) > 30,
                      lateLabel: '> 30d',
                      thumbSrc: resolveEntityImageUrl({
                        objectFileId: unit.photo_object_file_id,
                        coverImageId: unit.cover_image_id,
                        objectUrls,
                        coverUrls,
                        fallback: fallbackVehicleImage(unit.vehicle),
                      }),
                    }))}
                    href={`/${role}/vehicle-inventory?status=incoming`}
                  />
                  <PipelineList
                    title="In transit"
                    description="Cars moving between branches. Mark them received when they arrive."
                    total={info.pipeline.in_transit_total}
                    rows={info.pipeline.in_transit.map((unit) => ({
                      id: unit.id,
                      vin: unit.vin,
                      line: `${unit.vehicle}${unit.color ? ` · ${unit.color}` : ''}`,
                      meta: `${unit.from_branch ?? 'Unknown'} → ${unit.to_branch ?? 'Unknown'} · ${daysAgo(unit.since, now)}d`,
                      late: daysAgo(unit.since, now) > 7,
                      lateLabel: '> 7d',
                      thumbSrc: resolveEntityImageUrl({
                        objectFileId: unit.photo_object_file_id,
                        coverImageId: unit.cover_image_id,
                        objectUrls,
                        coverUrls,
                        fallback: fallbackVehicleImage(unit.vehicle),
                      }),
                    }))}
                    href={`/${role}/stock-transfer`}
                  />
                  <PipelineList
                    title="On hold"
                    description="Cars blocked from sale. Release or fix them."
                    total={info.pipeline.on_hold_total}
                    rows={info.pipeline.on_hold.map((unit) => ({
                      id: unit.id,
                      vin: unit.vin,
                      line: `${unit.vehicle}${unit.color ? ` · ${unit.color}` : ''}`,
                      meta: `${unit.branch ?? ''} · on hold ${daysAgo(unit.since, now)}d`,
                      late: daysAgo(unit.since, now) > 14,
                      lateLabel: '> 14d',
                      thumbSrc: resolveEntityImageUrl({
                        objectFileId: unit.photo_object_file_id,
                        coverImageId: unit.cover_image_id,
                        objectUrls,
                        coverUrls,
                        fallback: fallbackVehicleImage(unit.vehicle),
                      }),
                    }))}
                    href={`/${role}/vehicle-inventory?status=hold`}
                  />
                </div>
              )}
            </div>
          ) : null}
          {activeTab === 'fleet' ? (
            <WorkState work={work}>{(data) => <FleetTab data={data} />}</WorkState>
          ) : null}
        </div>
      </div>

      <AllocateForBookingDialog
        bookingId={allocating}
        open={Boolean(allocating)}
        onOpenChange={(open) => !open && setAllocating(null)}
        transferHref={`/${role}/stock-transfer`}
      />
    </div>
  );
}

function TodayCompactBar({ info, role }: { info: InventoryInsights; role: string }) {
  const items = [
    {
      label: 'Received',
      value: info.today.received,
      icon: ArrowDownToLine,
      chip: 'bg-emerald-50 text-emerald-700',
    },
    {
      label: 'Allocated',
      value: info.today.allocated,
      icon: BookmarkCheck,
      chip: 'bg-blue-50 text-blue-700',
    },
    {
      label: 'Released',
      value: info.today.released,
      icon: RotateCcw,
      chip: 'bg-amber-50 text-amber-700',
    },
    {
      label: 'Transferred',
      value: info.today.transferred,
      icon: ArrowLeftRight,
      chip: 'bg-violet-50 text-violet-700',
    },
    {
      label: 'Delivered',
      value: info.today.delivered,
      icon: CheckCircle2,
      chip: 'bg-cyan-50 text-cyan-700',
    },
  ] as const;

  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <span className="font-medium text-muted-foreground">Today:</span>
      {items.map((item) => {
        const Icon = item.icon;
        return (
          <span
            key={item.label}
            className="inline-flex items-center gap-1 rounded-full border border-slate-200/80 bg-slate-50/70 px-2 py-0.5 text-heading-soft"
          >
            <span className={cn('grid size-4 place-items-center rounded-full', item.chip)}>
              <Icon className="size-2.5" />
            </span>
            <span>{item.label}</span>
            <span className="font-semibold tabular-nums text-heading">
              {item.value.toLocaleString('en-IN')}
            </span>
          </span>
        );
      })}
      <Link
        href={`/${role}/stock-transfer`}
        className="ml-1 inline-flex items-center gap-1 text-[11px] font-medium text-blue-600 hover:underline"
      >
        Movements <ArrowRight className="size-3" />
      </Link>
    </div>
  );
}

function WaitingCard({
  info,
  role,
  canAllocate,
  coverUrls,
  onAllocate,
}: {
  info: InventoryInsights;
  role: string;
  canAllocate: boolean;
  coverUrls?: Record<string, string>;
  onAllocate: (bookingId: string) => void;
}) {
  const [activeFilter, setActiveFilter] = useState<WaitingFilter>('all');
  const summary = info.waiting_summary;
  const chips: Array<{
    key: WaitingFilter;
    label: string;
    value: number;
    tone: string;
  }> = [
    {
      key: 'can_allocate_now',
      label: 'Can get a car now',
      value: summary.can_allocate_now,
      tone: 'text-emerald-700',
    },
    {
      key: 'free_elsewhere',
      label: 'In another branch',
      value: summary.free_elsewhere,
      tone: 'text-blue-700',
    },
    {
      key: 'on_the_way_only',
      label: 'Only on the way',
      value: summary.on_the_way_only,
      tone: 'text-amber-700',
    },
    {
      key: 'no_stock',
      label: 'No stock at all',
      value: summary.no_stock,
      tone: 'text-rose-700',
    },
    {
      key: 'due_7_days',
      label: 'Due in 7 days',
      value: summary.due_7_days,
      tone: 'text-amber-700',
    },
    {
      key: 'overdue',
      label: 'Delivery overdue',
      value: summary.overdue,
      tone: 'text-rose-700',
    },
    {
      key: 'no_variant',
      label: 'No variant recorded',
      value: summary.no_variant,
      tone: 'text-muted-foreground',
    },
  ];

  const visibleRows = useMemo(
    () => info.waiting.filter((row) => matchesWaitingFilter(row, activeFilter)),
    [info.waiting, activeFilter],
  );
  const activeChipLabel = chips.find((c) => c.key === activeFilter)?.label;

  return (
    <SectionCard
      title={`Bookings waiting for a car · ${summary.total}`}
      description="Soonest delivery first. Click a bucket to filter or allocate directly — the booking turns Allocated for Sales and Delivery."
      actionHref={`/${role}/stock-allocation`}
      actionLabel="Stock allocation"
      flush
    >
      <div className="border-b border-slate-100 bg-slate-50/40 p-4">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-7">
          {chips.map((chip) => {
            const selected = activeFilter === chip.key;
            return (
              <button
                key={chip.key}
                type="button"
                aria-pressed={selected}
                onClick={() => setActiveFilter(selected ? 'all' : chip.key)}
                className={cn(
                  'rounded-lg border bg-white p-2.5 text-left transition-all hover:-translate-y-0.5 hover:border-blue-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                  selected ? 'border-blue-300 ring-1 ring-blue-200' : 'border-slate-200/90',
                )}
              >
                <p
                  className={cn(
                    'text-lg font-bold leading-tight tabular-nums',
                    chip.value ? chip.tone : 'text-muted-foreground',
                  )}
                >
                  {chip.value.toLocaleString('en-IN')}
                </p>
                <p className="mt-0.5 text-[11px] font-medium text-muted-foreground">{chip.label}</p>
              </button>
            );
          })}
        </div>
        {activeFilter !== 'all' ? (
          <div className="mt-2.5 flex items-center justify-between gap-2 text-xs">
            <span className="text-muted-foreground">
              Showing <span className="font-semibold text-heading">{visibleRows.length}</span>{' '}
              matching <span className="font-medium text-heading">{activeChipLabel}</span>
            </span>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-heading"
              onClick={() => setActiveFilter('all')}
            >
              <X className="size-3.5" />
              Show all
            </Button>
          </div>
        ) : null}
      </div>

      {visibleRows.length ? (
        <div className="overflow-x-auto">
          <Table className="[&_th]:px-3 [&_td]:px-3 [&_th:first-child]:pl-4 [&_td:first-child]:pl-4 [&_th:last-child]:pr-4 [&_td:last-child]:pr-4">
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="uppercase">Booking</TableHead>
                <TableHead className="uppercase">Car booked</TableHead>
                <TableHead className="uppercase">Booked</TableHead>
                <TableHead className="uppercase">Delivery</TableHead>
                <TableHead className="uppercase">Stock</TableHead>
                <TableHead className="w-px text-right uppercase">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visibleRows.map((row) => {
                const delivery = deliveryLabel(row);
                const thumb = resolveEntityImageUrl({
                  coverImageId: row.cover_image_id,
                  coverUrls,
                  fallback: fallbackVehicleImage(row.vehicle ?? ''),
                });
                return (
                  <TableRow key={row.id}>
                    <TableCell className="max-w-[210px]">
                      <p className="truncate font-semibold text-heading">{row.booking_number}</p>
                      <p
                        className="truncate text-[11px] text-muted-foreground"
                        title={`${row.customer_name ?? 'Customer'} · ${row.consultant_name ?? 'No consultant'}`}
                      >
                        {row.customer_name ?? 'Customer'} · {row.consultant_name ?? 'No consultant'}
                      </p>
                    </TableCell>
                    <TableCell className="max-w-[260px]">
                      <div className="flex items-center gap-2.5">
                        <CatalogThumbnail src={thumb} alt={row.vehicle ?? 'Vehicle'} size="sm" />
                        <div className="min-w-0">
                          <p
                            className="truncate font-medium text-heading-soft"
                            title={row.vehicle ?? ''}
                          >
                            {row.vehicle ?? '—'}
                          </p>
                          <p className="truncate text-[11px] text-muted-foreground">
                            {row.color ?? 'Any colour'} · {row.branch_name}
                          </p>
                        </div>
                      </div>
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-xs tabular-nums">
                      <p className="text-heading-soft">{formatDate(row.created_at)}</p>
                      <p className="text-[11px] text-muted-foreground">
                        {row.days_waiting}d waiting
                      </p>
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-xs tabular-nums">
                      <p className={delivery.tone}>{delivery.text}</p>
                      {row.expected_delivery_date ? (
                        <p className="text-[11px] text-muted-foreground">
                          {formatDate(row.expected_delivery_date)}
                        </p>
                      ) : null}
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      <StockMatch row={row} />
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-right">
                      {canAllocate && row.vehicle && (row.free_here || row.free_elsewhere) ? (
                        <Button
                          size="sm"
                          className="h-7 px-2.5 text-xs"
                          variant={row.free_here ? 'default' : 'outline'}
                          onClick={() => onAllocate(row.id)}
                        >
                          {row.free_here ? 'Pick a car' : 'See cars'}
                        </Button>
                      ) : null}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
          {activeFilter === 'all' && summary.total > info.waiting.length ? (
            <p className="border-t px-4 py-2.5 text-xs text-muted-foreground">
              Showing the {info.waiting.length} most urgent of {summary.total}. Open{' '}
              <Link href={`/${role}/stock-allocation`} className="text-blue-700 hover:underline">
                Stock allocation
              </Link>{' '}
              for the full queue.
            </p>
          ) : null}
        </div>
      ) : (
        <div className="p-6">
          <EmptyState
            bare
            title={
              activeFilter === 'all'
                ? 'No booking is waiting for a car'
                : 'No waiting bookings match this filter'
            }
            description={
              activeFilter === 'all'
                ? 'Every confirmed booking has one.'
                : 'Click Show all above to view all waiting bookings.'
            }
          />
        </div>
      )}
    </SectionCard>
  );
}

function AgeingCard({
  info,
  role,
  coverUrls,
  objectUrls,
}: {
  info: InventoryInsights;
  role: string;
  coverUrls?: Record<string, string>;
  objectUrls?: Record<string, string>;
}) {
  const bandHref: Record<string, string> = {
    '0-30': '0-30',
    '31-60': '31-60',
    '61-90': '61-90',
    '90+': '90-plus',
  };
  const totalUnits = Math.max(
    1,
    info.ageing.bands.reduce((sum, band) => sum + band.units, 0),
  );
  const chartData = info.ageing.bands.map((band) => ({
    name: `${band.band} days`,
    value: band.units,
    color: ageingBandColor[band.band] ?? '#64748b',
  }));

  return (
    <SectionCard
      title="Unsold stock by age"
      description={`${info.ageing.unsold_units.toLocaleString('en-IN')} free or on-hold cars worth ${formatCompactCurrency(info.ageing.unsold_value)} at ex-showroom price.`}
      actionHref={`/${role}/stock-ageing`}
      actionLabel="Stock ageing"
    >
      <div className="grid gap-6 xl:grid-cols-12">
        <div className="space-y-4 xl:col-span-6">
          {info.ageing.unsold_units > 0 ? (
            <EChart
              kind="bar"
              data={chartData}
              seriesNames={['Unsold cars', '']}
              hideLegend
              className="h-[190px]"
            />
          ) : null}
          <div className="overflow-x-auto rounded-lg border border-slate-200/80">
            <Table className="[&_th]:px-3 [&_td]:px-3">
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className="uppercase">Days in stock</TableHead>
                  <TableHead className="uppercase">Share</TableHead>
                  <TableHead className="text-right uppercase">Cars</TableHead>
                  <TableHead className="text-right uppercase">Value</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {info.ageing.bands.map((band) => {
                  const pct = Math.round((band.units / totalUnits) * 100);
                  return (
                    <TableRow key={band.band}>
                      <TableCell>
                        <Link
                          href={`/${role}/stock-ageing?age=${bandHref[band.band] ?? band.band}`}
                          className="font-medium text-blue-700 hover:underline"
                        >
                          {band.band} days
                        </Link>
                      </TableCell>
                      <TableCell className="w-28">
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
                          <div
                            style={{ width: `${pct}%` }}
                            className={cn(
                              'h-full rounded-full',
                              band.band === '90+'
                                ? 'bg-rose-600'
                                : band.band === '61-90'
                                  ? 'bg-orange-500'
                                  : band.band === '31-60'
                                    ? 'bg-amber-500'
                                    : 'bg-emerald-500',
                            )}
                          />
                        </div>
                      </TableCell>
                      <TableCell
                        className={cn(
                          'text-right font-semibold tabular-nums',
                          band.band === '90+' && band.units > 0 ? 'text-rose-700' : 'text-heading',
                        )}
                      >
                        {band.units}
                      </TableCell>
                      <TableCell className="text-right tabular-nums text-heading-soft">
                        {formatCompactCurrency(band.value)}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        </div>

        <div className="xl:col-span-6">
          <div className="mb-2.5 flex items-center justify-between gap-2">
            <p className="text-xs font-semibold text-heading">
              Oldest unsold cars · push these to sales
            </p>
            <span className="text-[11px] text-muted-foreground">Sorted by age</span>
          </div>
          {info.ageing.oldest.length ? (
            <ul className="space-y-2">
              {info.ageing.oldest.map((unit) => {
                const thumb = resolveEntityImageUrl({
                  objectFileId: unit.photo_object_file_id,
                  coverImageId: unit.cover_image_id,
                  objectUrls,
                  coverUrls,
                  fallback: fallbackVehicleImage(unit.vehicle),
                });
                return (
                  <li
                    key={unit.id}
                    className="flex items-center gap-3 rounded-lg border border-slate-200/80 bg-slate-50/40 p-2.5 text-sm"
                  >
                    <CatalogThumbnail src={thumb} alt={unit.vehicle} size="sm" />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate font-medium text-heading">
                          {unit.vehicle}
                          {unit.color ? ` · ${unit.color}` : ''}
                        </span>
                        <StatusBadge value={unit.status === 'HOLD' ? 'HOLD' : 'AVAILABLE'} />
                      </div>
                      <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                        {unit.vin}
                        {unit.branch ? ` · ${unit.branch}` : ''}
                      </p>
                    </div>
                    <div className="shrink-0 text-right text-xs">
                      <span
                        className={cn(
                          'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-semibold tabular-nums',
                          unit.days > 90
                            ? 'bg-rose-50 text-rose-700'
                            : unit.days > 60
                              ? 'bg-amber-50 text-amber-800'
                              : 'bg-slate-100 text-heading-soft',
                        )}
                      >
                        <CircleAlert className="size-3" />
                        {unit.days}d
                      </span>
                      <p className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
                        {unit.price ? formatCompactCurrency(unit.price) : 'No cost or price yet'}
                      </p>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <EmptyState
              bare
              title="No unsold stock"
              description="No free or on-hold vehicles currently in stock."
            />
          )}
        </div>
      </div>
    </SectionCard>
  );
}

function PipelineList({
  title,
  description,
  total,
  rows,
  href,
}: {
  title: string;
  description: string;
  total: number;
  rows: {
    id: string;
    vin: string;
    line: string;
    meta: string;
    late: boolean;
    lateLabel: string;
    thumbSrc: string;
  }[];
  href: string;
}) {
  return (
    <SectionCard
      title={`${title} · ${total}`}
      description={description}
      actionHref={href}
      actionLabel="Open"
    >
      {rows.length ? (
        <ul className="space-y-2">
          {rows.map((row) => (
            <li
              key={row.id}
              className={cn(
                'flex items-center gap-2.5 rounded-lg border p-2.5 text-sm',
                row.late ? 'border-rose-200/80 bg-rose-50/30' : 'border-slate-200/80 bg-white',
              )}
            >
              <CatalogThumbnail src={row.thumbSrc} alt={row.line} size="sm" />
              <div className="min-w-0 flex-1">
                <div className="flex items-start justify-between gap-2">
                  <p className="min-w-0 truncate font-medium text-heading">{row.line}</p>
                  {row.late ? (
                    <Badge variant="destructive" className="shrink-0 text-[10px]">
                      {row.lateLabel}
                    </Badge>
                  ) : null}
                </div>
                <p
                  className={cn(
                    'mt-0.5 truncate text-[11px]',
                    row.late ? 'font-medium text-rose-700' : 'text-muted-foreground',
                  )}
                >
                  <span className="font-mono">{row.vin}</span> · {row.meta}
                </p>
              </div>
            </li>
          ))}
          {total > rows.length ? (
            <li>
              <Link
                href={href}
                className="inline-flex items-center gap-1 pt-1 text-xs font-medium text-blue-700 hover:underline"
              >
                {total - rows.length} more <ArrowRight className="size-3" />
              </Link>
            </li>
          ) : null}
        </ul>
      ) : (
        <EmptyState bare title={`Nothing ${title.toLowerCase()}`} />
      )}
    </SectionCard>
  );
}

/** EChart's own donut palette, so the side legend dots match the slices. */
const donutPalette = [
  '#2563eb',
  '#14b8a6',
  '#f59e0b',
  '#8b5cf6',
  '#ef4444',
  '#0ea5e9',
  '#22c55e',
  '#ec4899',
  '#64748b',
  '#a16207',
  '#4f46e5',
];

/** A chart legend beside the chart: dot, name, count (and share), one even row each. */
function ChartLegend({
  rows,
  showShare = false,
}: {
  rows: Array<{ name: string; value: number; color: string }>;
  showShare?: boolean;
}) {
  const total = rows.reduce((sum, row) => sum + row.value, 0);
  return (
    <ul className="min-w-0 flex-1 space-y-1.5 text-xs">
      {rows.map((row) => (
        <li key={row.name} className="flex items-center gap-2">
          <span className="size-2.5 shrink-0 rounded-sm" style={{ backgroundColor: row.color }} />
          <span className="min-w-0 flex-1 truncate text-heading-soft" title={row.name}>
            {row.name}
          </span>
          <span className="font-semibold text-heading tabular-nums">
            {row.value.toLocaleString('en-IN')}
          </span>
          {showShare ? (
            <span className="w-9 text-right text-muted-foreground tabular-nums">
              {total ? Math.round((row.value / total) * 100) : 0}%
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
