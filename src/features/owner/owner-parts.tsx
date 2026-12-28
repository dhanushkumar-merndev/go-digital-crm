'use client';

import {
  ArrowDownRight,
  ArrowUpRight,
  ImageDown,
  MessageCircleQuestion,
  Minus,
} from 'lucide-react';
import Link from 'next/link';
import {
  createContext,
  useContext,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react';
import { EChart } from '@/components/charts/e-chart';
import { BranchPicker } from '@/components/shared/branch-picker';
import { chipClass } from '@/components/shared/metric-card';
import { PageHeader } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { PerformanceDateRangeSelector } from '@/components/shared/performance-date-range-selector';
import { SectionCard } from '@/components/shared/section-card';
import { TablePagination } from '@/components/shared/table-pagination';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import type { Tone } from '@/features/dashboards/dashboard-tone';
import type { PageSpec } from '@/lib/domain';
import {
  formatCompactCurrency,
  formatDate,
  formatDayMonth,
  formatNumber,
  humanizeEnum,
} from '@/lib/format';
import { cn } from '@/lib/utils';
import { useOwnerRecords, type OwnerOverview, type OwnerRecordKind } from './owner-api';
import { AskWhyDialog } from './owner-ask-why';
import { useOwnerView } from './owner-view-store';

/** Good, watch and act now, the same three colours on every owner page. */
export const ownerColors = { good: '#10b981', watch: '#f59e0b', act: '#f43f5e', main: '#2563eb' };

export function OwnerPageHeader({
  spec,
  description,
  branches,
  withoutDates,
}: {
  spec: PageSpec;
  description?: ReactNode;
  branches: OwnerOverview['branches'];
  /** For a page about right now, where a period would mean nothing. */
  withoutDates?: boolean;
}) {
  const view = useOwnerView();
  return (
    <PageHeader
      spec={{ ...spec, primaryAction: undefined }}
      description={description}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <BranchPicker
            branches={branches.map((row) => ({ id: row.branch_id, name: row.branch }))}
            value={view.branchId}
            allLabel="All showrooms"
            onChange={view.setBranch}
          />
          {withoutDates ? null : (
            <PerformanceDateRangeSelector longPeriods value={view.range} onChange={view.setRange} />
          )}
        </div>
      }
    />
  );
}

/** "+12%" against the earlier number, and whether that is good news. */
export function changeOf(current: number, previous: number, lowerIsBetter = false) {
  if (!previous) return null;
  const share = Math.round(((current - previous) / previous) * 100);
  return {
    text: share > 999 ? 'over 10×' : `${share > 0 ? '+' : ''}${share}%`,
    direction: Math.sign(share),
    good: share === 0 ? null : share > 0 !== lowerIsBetter,
  };
}

export function periodText({ from, to }: { from: string; to: string }) {
  return from === to ? formatDayMonth(from) : `${formatDayMonth(from)} – ${formatDayMonth(to)}`;
}

/** A number, its shape over the period and how it moved. Pressing it opens what is behind it. */
export function TrendCard({
  label,
  value,
  icon: Icon,
  tone = 'blue',
  color = ownerColors.main,
  trend,
  change,
  against,
  note,
  onOpen,
}: {
  label: string;
  value: string;
  icon: ComponentType<{ className?: string }>;
  tone?: Tone;
  color?: string;
  trend?: number[];
  change?: ReturnType<typeof changeOf>;
  against?: string;
  note?: string;
  onOpen?: () => void;
}) {
  const data = useMemo(
    () => trend?.map((point, index) => ({ name: String(index), value: point })) ?? [],
    [trend],
  );
  const colors = useMemo(() => [color], [color]);
  const Arrow = !change?.direction ? Minus : change.direction > 0 ? ArrowUpRight : ArrowDownRight;
  const body = (
    <Card
      data-kpi
      className={cn(
        'flex h-full min-w-0 flex-col overflow-hidden border-slate-200/90 text-left shadow-none transition-all',
        onOpen && 'group-hover:-translate-y-0.5 group-hover:border-blue-200 group-hover:shadow-sm',
      )}
    >
      <div className="flex items-center gap-2.5 px-4 pt-4">
        <span className={cn('grid size-8 shrink-0 place-items-center rounded-lg', chipClass(tone))}>
          <Icon className="size-4" />
        </span>
        <p className="min-w-0 text-[11px] font-semibold leading-4 text-heading-soft">{label}</p>
      </div>
      <p className="mt-3 px-4 text-[26px] font-bold leading-none tracking-tight tabular-nums text-heading">
        {value}
      </p>
      <p className="mt-2 flex min-h-4 flex-wrap items-center gap-x-1 px-4 text-[10px] text-muted-foreground">
        {change ? (
          <span
            className={cn(
              'inline-flex items-center gap-0.5 font-semibold',
              change.good === null
                ? 'text-muted-foreground'
                : change.good
                  ? 'text-emerald-600'
                  : 'text-rose-600',
            )}
          >
            <Arrow className="size-3" /> {change.text}
          </span>
        ) : null}
        <span>{change ? against : note}</span>
      </p>
      <div className="mt-auto pt-2">
        {data.length > 1 && data.some((point) => point.value) ? (
          <EChart kind="line" sparkline data={data} colors={colors} className="h-9" />
        ) : (
          <div className="h-9" />
        )}
      </div>
    </Card>
  );
  return onOpen ? (
    <button
      type="button"
      onClick={onOpen}
      className="group h-full min-w-0 rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
    >
      {body}
    </button>
  ) : (
    body
  );
}

/** A chart in its card, with "Save as picture" and one plain line for nothing to draw. */
export function ChartCard({
  title,
  description,
  empty,
  emptyText = 'Nothing happened in this period',
  action,
  picture = true,
  className,
  children,
}: {
  title: string;
  description?: string;
  empty?: boolean;
  emptyText?: string;
  action?: ReactNode;
  /** Off for a card that is not drawn as a chart. */
  picture?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const ask = useContext(AskContext);
  return (
    <SectionCard
      title={title}
      description={description}
      className={className}
      action={
        <div className="flex shrink-0 items-center gap-1">
          {action}
          {empty || !ask ? null : (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8 text-muted-foreground"
              title="Ask why"
              aria-label={`Ask why about ${title}`}
              onClick={() => ask(title)}
            >
              <MessageCircleQuestion className="size-4" />
            </Button>
          )}
          {empty || !picture ? null : (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8 text-muted-foreground"
              title="Save as picture"
              aria-label={`Save ${title} as picture`}
              onClick={() => {
                const svg = frame.current?.querySelector('svg[width]:not(.lucide)');
                if (svg) void savePicture(svg as SVGSVGElement, title);
              }}
            >
              <ImageDown className="size-4" />
            </Button>
          )}
        </div>
      }
    >
      {empty ? (
        <EmptyState bare title={emptyText} className="h-full justify-center" />
      ) : (
        <div ref={frame}>{children}</div>
      )}
    </SectionCard>
  );
}

/** Draws the chart on white with its title, so it reads on its own in a chat or a slide. */
async function savePicture(svg: SVGSVGElement, title: string) {
  const width = Number(svg.getAttribute('width'));
  const height = Number(svg.getAttribute('height'));
  const copy = svg.cloneNode(true) as SVGSVGElement;
  copy.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  const url = URL.createObjectURL(
    new Blob([new XMLSerializer().serializeToString(copy)], { type: 'image/svg+xml' }),
  );
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = (width + 48) * 2;
    canvas.height = (height + 80) * 2;
    const context = canvas.getContext('2d')!;
    context.scale(2, 2);
    context.fillStyle = '#fff';
    context.fillRect(0, 0, width + 48, height + 80);
    context.fillStyle = '#101828';
    context.font = '600 16px Inter, system-ui, sans-serif';
    context.fillText(title, 24, 34);
    context.drawImage(image, 24, 56, width, height);
    const link = document.createElement('a');
    link.href = canvas.toDataURL('image/png');
    link.download = `${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.png`;
    link.click();
  } finally {
    URL.revokeObjectURL(url);
  }
}

type Opened = { kind: OwnerRecordKind; title: string; value?: string | null };
const RecordsContext = createContext<(opened: Opened) => void>(() => undefined);
/** Asks a manager about a chart. */
const AskContext = createContext<((topic: string) => void) | null>(null);
/** Opens the list behind a number or a bar. */
export const useOpenRecords = () => useContext(RecordsContext);

export function OwnerRecordsProvider({ children }: { children: ReactNode }) {
  const [opened, setOpened] = useState<Opened | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  return (
    <RecordsContext.Provider value={setOpened}>
      <AskContext.Provider value={setAsking}>{children}</AskContext.Provider>
      {asking ? <AskWhyDialog topic={asking} onClose={() => setAsking(null)} /> : null}
      <Sheet open={Boolean(opened)} onOpenChange={(open) => (open ? null : setOpened(null))}>
        <SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-xl">
          {opened ? (
            <RecordList key={`${opened.kind}:${opened.value ?? ''}`} opened={opened} />
          ) : null}
        </SheetContent>
      </Sheet>
    </RecordsContext.Provider>
  );
}

const waitingKinds: OwnerRecordKind[] = [
  'due',
  'loans',
  'payouts',
  'stock',
  'operations',
  'pending_cars',
  'open_complaints',
  'person_overdue',
  'orphans',
  'late_cars',
  'no_car',
  'old_stock',
  'complaints',
  'followups',
  'approvals',
  'unanswered',
];

function RecordList({ opened }: { opened: Opened }) {
  const view = useOwnerView();
  const [page, setPage] = useState(1);
  const records = useOwnerRecords({
    kind: opened.kind,
    value: opened.value,
    range: view.range,
    branchId: view.branchId,
    page,
  });
  const waiting = waitingKinds.includes(opened.kind);
  const [today] = useState(() => Date.now());
  return (
    <>
      <SheetHeader className="border-b">
        <SheetTitle>{opened.title}</SheetTitle>
        <SheetDescription>
          {records.data ? `${formatNumber(records.data.total)} in total · ` : ''}
          {waiting ? 'waiting now, oldest first' : `${periodText(view.range)}, newest first`}
        </SheetDescription>
      </SheetHeader>
      <div className="min-h-0 flex-1 divide-y overflow-y-auto">
        {records.isPending ? (
          Array.from({ length: 8 }, (_, index) => <Skeleton key={index} className="m-4 h-12" />)
        ) : records.isError ? (
          <ErrorState
            className="border-0"
            title="The list could not be loaded"
            onRetry={() => void records.refetch()}
          />
        ) : records.data.rows.length ? (
          records.data.rows.map((row) => {
            const days = row.at ? Math.floor((today - Date.parse(row.at)) / 86_400_000) : 0;
            const body = (
              <>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-heading">{row.name}</p>
                  {row.detail ? (
                    <p className="truncate text-xs text-muted-foreground">{row.detail}</p>
                  ) : null}
                  <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
                    {[row.branch, row.owner].filter(Boolean).join(' · ')}
                  </p>
                </div>
                <div className="shrink-0 space-y-1 text-right">
                  {row.amount ? (
                    <p className="text-sm font-semibold tabular-nums text-heading">
                      {formatCompactCurrency(row.amount)}
                    </p>
                  ) : null}
                  {waiting && days > 0 ? (
                    <Badge variant={days > 30 ? 'rose' : 'warning'}>{days} days</Badge>
                  ) : row.status ? (
                    <Badge variant="secondary">{humanizeEnum(row.status)}</Badge>
                  ) : null}
                  <p className="text-[11px] text-muted-foreground">{formatDate(row.at)}</p>
                </div>
              </>
            );
            const style = 'flex items-start gap-3 px-4 py-3';
            return row.customer_id ? (
              <Link
                key={row.id}
                href={`/business-owner/customers/${row.customer_id}`}
                className={cn(style, 'transition-colors hover:bg-muted/50')}
              >
                {body}
              </Link>
            ) : (
              <div key={row.id} className={style}>
                {body}
              </div>
            );
          })
        ) : (
          <EmptyState bare title="Nothing here" />
        )}
      </div>
      {records.data && records.data.total > 25 ? (
        <TablePagination
          page={page}
          pageSize={25}
          total={records.data.total}
          onPageChange={setPage}
          className="border-t"
        />
      ) : null}
    </>
  );
}

type PageQuery<T> = {
  data: T | undefined;
  isError: boolean;
  isFetching: boolean;
  isPlaceholderData: boolean;
  refetch: () => unknown;
};

/** Loading, failed and shown, the same on every owner page. */
export function OwnerBody<T>({
  query,
  what,
  reference,
  children,
}: {
  query: PageQuery<T>;
  what: string;
  reference: string;
  children: (data: T) => ReactNode;
}) {
  if (query.data !== undefined)
    return (
      <div className={cn('space-y-5 transition-opacity', query.isPlaceholderData && 'opacity-60')}>
        {children(query.data)}
      </div>
    );
  if (query.isError)
    return (
      <ErrorState
        title={`${what} could not be loaded`}
        description="Try again. If it keeps failing, tell your Client Admin."
        reference={reference}
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );
  return <OwnerLoading />;
}

/** A small either-or choice in the corner of a chart. */
export function Switcher<T extends string>({
  options,
  value,
  onChange,
}: {
  options: ReadonlyArray<readonly [T, string]>;
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div className="flex rounded-md border p-0.5">
      {options.map(([key, label]) => (
        <Button
          key={key}
          type="button"
          size="sm"
          variant={key === value ? 'secondary' : 'ghost'}
          aria-pressed={key === value}
          className="h-6 px-2 text-[11px]"
          onClick={() => onChange(key)}
        >
          {label}
        </Button>
      ))}
    </div>
  );
}

export const cardGrid = 'grid grid-cols-2 gap-2.5 lg:grid-cols-3 xl:grid-cols-6';
export const bandColors = [ownerColors.good, '#84cc16', ownerColors.watch, ownerColors.act];
export const monthName = (month: string) =>
  new Date(`${month}T00:00:00`).toLocaleDateString('en-IN', { month: 'short', year: '2-digit' });

export function OwnerLoading() {
  return (
    <>
      <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-3 xl:grid-cols-6">
        {Array.from({ length: 6 }, (_, index) => (
          <Skeleton key={index} className="h-[150px] rounded-xl" />
        ))}
      </div>
      <div className="grid gap-4 xl:grid-cols-2">
        <Skeleton className="h-[330px] rounded-xl" />
        <Skeleton className="h-[330px] rounded-xl" />
      </div>
    </>
  );
}

export function formatWait(value: number | null) {
  if (value === null) return '—';
  if (value < 60) return `${value} min`;
  if (value < 1440) return `${Number((value / 60).toFixed(1))} h`;
  return `${Number((value / 1440).toFixed(1))} days`;
}
