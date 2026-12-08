'use client';

import { useQuery } from '@tanstack/react-query';
import {
  ArrowRight,
  BadgeAlert,
  CalendarClock,
  CarFront,
  CheckCircle2,
  CircleAlert,
  ClipboardList,
  Clock3,
  FileWarning,
  Hand,
  Info,
  KeyRound,
  PackageSearch,
  Repeat2,
  ShieldAlert,
  Sparkles,
  Truck,
  UserRound,
  Wrench,
  XCircle,
  type LucideIcon,
} from 'lucide-react';
import Link from 'next/link';
import { Meter, type MeterTone } from '@/components/shared/meter';
import { ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { toneStyles, type Tone } from '@/features/dashboards/dashboard-tone';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import { fetchInventoryDashboardWork, type InventoryDashboardWork } from './inventory-requests-api';

// The work half of the Inventory dashboard (AGENTS.md §54.7 §9): what needs action now, requests
// and each person's load, cars on order and test-drive fleet health. Built from the standard parts
// in docs/ui-standards.md: even tile grids, Meter rows instead of wrapping pills.

const kindLabels: Record<string, string> = {
  BOOKING_CAR: 'Booking car',
  TEST_DRIVE_CAR: 'Test-drive car',
  REPLACE_CAR: 'Replace car',
  RELEASE_CAR: 'Release car',
};

function shortDate(value: string | null) {
  if (!value) return '—';
  return new Date(value).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
}

export function useInventoryDashboardWork(branchId: string | null, scopeKey: readonly unknown[]) {
  return useQuery({
    queryKey: ['inventory-dashboard-work', ...scopeKey, branchId],
    queryFn: ({ signal }) => fetchInventoryDashboardWork(branchId, signal),
    retry: retryRpcRead,
  });
}

/** One even-height count tile: icon chip, number, label, optional hint. */
function StatTile({
  label,
  value,
  icon: Icon,
  tone,
  href,
  hint,
  alert = false,
}: {
  label: string;
  value: number;
  icon: LucideIcon;
  tone: Tone;
  href?: string;
  hint?: string;
  /** Colour the number when it is above zero (late, failed, waiting). */
  alert?: boolean;
}) {
  const body = (
    <>
      <span
        className={cn('grid size-8 shrink-0 place-items-center rounded-lg', toneStyles[tone].icon)}
      >
        <Icon className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span
          className={cn(
            'block text-xl leading-6 font-semibold text-heading tabular-nums',
            alert && value > 0 && (tone === 'rose' ? 'text-rose-700' : 'text-amber-700'),
          )}
        >
          {value.toLocaleString('en-IN')}
        </span>
        <span className="block truncate text-xs font-medium text-heading-soft">{label}</span>
        <span className="block h-4 truncate text-[11px] text-muted-foreground">{hint ?? ''}</span>
      </span>
    </>
  );
  const className =
    'flex h-full items-start gap-3 rounded-lg border border-slate-200/90 bg-white p-3 text-left';
  return href ? (
    <Link href={href} className={cn(className, 'transition-colors hover:bg-slate-50')}>
      {body}
    </Link>
  ) : (
    <div className={className}>{body}</div>
  );
}

type ActionItem = {
  key: string;
  title: string;
  detail: string;
  severity: 'high' | 'medium' | 'low';
  href?: string;
};

const severityIcon = { high: CircleAlert, medium: Clock3, low: Info };
const severityTone = {
  high: 'bg-rose-50 text-rose-600',
  medium: 'bg-amber-50 text-amber-600',
  low: 'bg-blue-50 text-blue-600',
};

/**
 * "Needs action now": every exception the desk should clear, from real counts, each linking to
 * the filtered list. Zero-count items are left out; an empty list says so.
 */
export function NeedsActionNow({
  work,
  role,
  unsold90,
  shortVariants,
}: {
  work: InventoryDashboardWork | undefined;
  role: string;
  unsold90: number;
  shortVariants: number;
}) {
  const queue = `/${role}/stock-allocation`;
  const items: ActionItem[] = [];
  const add = (
    count: number,
    item: Omit<ActionItem, 'title'> & { title: (n: number) => string },
  ) => {
    if (count > 0) items.push({ ...item, title: item.title(count) });
  };
  if (work) {
    add(work.requests.changes, {
      key: 'changes',
      title: (n) => `${n} replace or release request${n === 1 ? '' : 's'}`,
      detail: 'A sale changed after a car was held. Swap or free the car.',
      severity: 'high',
      href: `${queue}?kind=CHANGES`,
    });
    add(work.requests.late, {
      key: 'late',
      title: (n) => `${n} request${n === 1 ? '' : 's'} past the delivery date`,
      detail: 'The customer’s delivery date has passed and no car is assigned.',
      severity: 'high',
      href: queue,
    });
    add(work.orders.late, {
      key: 'orders-late',
      title: (n) => `${n} stock order${n === 1 ? '' : 's'} late`,
      detail: 'Past the expected arrival. Chase the supplier or change the date.',
      severity: 'high',
      href: `/${role}/vehicle-inventory?view=orders`,
    });
    add(work.fleet.insurance_due + work.fleet.puc_due, {
      key: 'papers',
      title: (n) => `${n} fleet paper${n === 1 ? '' : 's'} expiring in 30 days`,
      detail: `Insurance ${work.fleet.insurance_due} · PUC ${work.fleet.puc_due}. A demo car cannot go out without them.`,
      severity: 'high',
    });
    add(work.requests.unclaimed, {
      key: 'unclaimed',
      title: (n) => `${n} request${n === 1 ? '' : 's'} nobody has taken`,
      detail: 'Take one from the queue so a customer is not left waiting.',
      severity: 'medium',
      href: `${queue}?mine=UNCLAIMED`,
    });
    add(work.fleet.service_due, {
      key: 'service',
      title: (n) => `${n} fleet car${n === 1 ? '' : 's'} due for service`,
      detail: 'Within 14 days or 500 km of the next service.',
      severity: 'medium',
    });
  }
  add(unsold90, {
    key: 'unsold90',
    title: (n) => `${n} car${n === 1 ? '' : 's'} unsold for 90+ days`,
    detail: 'Push them to Sales, transfer them, or ask for a discount approval.',
    severity: 'medium',
    href: `/${role}/stock-ageing?age=90-plus`,
  });
  add(shortVariants, {
    key: 'short',
    title: (n) => `${n} variant${n === 1 ? '' : 's'} short of cars`,
    detail: 'More bookings waiting than free cars. Order or transfer stock.',
    severity: 'medium',
  });

  return (
    <SectionCard
      title="Needs action now"
      description="Exceptions to clear today, most urgent first."
      contentClassName="p-3"
    >
      {items.length ? (
        <ul className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
          {items.map((item) => {
            const Icon = severityIcon[item.severity];
            const body = (
              <>
                <span
                  className={cn(
                    'grid size-8 shrink-0 place-items-center rounded-lg',
                    severityTone[item.severity],
                  )}
                >
                  <Icon className="size-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-semibold text-heading">
                    {item.title}
                  </span>
                  <span className="line-clamp-2 text-xs text-muted-foreground">{item.detail}</span>
                </span>
                {item.href ? (
                  <ArrowRight className="mt-2 size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
                ) : null}
              </>
            );
            const className =
              'group flex h-full min-h-[68px] items-start gap-3 rounded-lg border border-slate-200/90 bg-white p-3';
            return (
              <li key={item.key}>
                {item.href ? (
                  <Link href={item.href} className={cn(className, 'hover:bg-slate-50')}>
                    {body}
                  </Link>
                ) : (
                  <div className={className}>{body}</div>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="flex items-center gap-2 px-1 py-2 text-sm text-muted-foreground">
          <CheckCircle2 className="size-4 text-emerald-600" />
          Nothing needs action right now.
        </p>
      )}
    </SectionCard>
  );
}

/** Wraps a tab body: skeleton while loading, a retryable error, then the content. */
export function WorkState({
  work,
  children,
}: {
  work: ReturnType<typeof useInventoryDashboardWork>;
  children: (data: InventoryDashboardWork) => React.ReactNode;
}) {
  if (work.isPending) return <Skeleton className="h-64 w-full rounded-xl" />;
  if (work.isError || !work.data)
    return (
      <ErrorState
        title="Requests and orders could not be loaded"
        description="The stock figures above are unaffected. Try again in a moment."
        reference="GDM-INVENTORY-WORK"
        onRetry={() => void work.refetch()}
      />
    );
  return <>{children(work.data)}</>;
}

export function RequestsTab({ data, role }: { data: InventoryDashboardWork; role: string }) {
  const queue = `/${role}/stock-allocation`;
  const requests = data.requests;
  return (
    <div className="space-y-4">
      <SectionCard
        title="Requests"
        description="Bookings and test drives waiting on Inventory. Take one from the queue and close it."
        actionHref={queue}
        actionLabel="Open the queue"
      >
        <div className="grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-6">
          <StatTile
            label="Mine open"
            value={requests.mine}
            icon={UserRound}
            tone="blue"
            href={`${queue}?mine=MINE`}
            hint="Requests you took"
          />
          <StatTile
            label="In process"
            value={requests.in_process}
            icon={Hand}
            tone="cyan"
            href={`${queue}?status=IN_PROCESS`}
            hint="Taken, not closed"
          />
          <StatTile
            label="Late"
            value={requests.late}
            icon={CalendarClock}
            tone="rose"
            alert
            hint="Past the delivery date"
          />
          <StatTile
            label="Replace / release"
            value={requests.changes}
            icon={Repeat2}
            tone="amber"
            alert
            href={`${queue}?kind=CHANGES`}
            hint="Sale changed after hold"
          />
          <StatTile
            label="Done today"
            value={requests.done_today}
            icon={CheckCircle2}
            tone="emerald"
            href={`${queue}?status=DONE`}
            hint="Closed since midnight"
          />
          <StatTile
            label="Failed, 30 days"
            value={requests.failed_30d}
            icon={XCircle}
            tone="rose"
            alert
            href={`${queue}?status=FAILED`}
            hint="Could not be met"
          />
        </div>
      </SectionCard>

      <div className={cn('grid gap-4', data.is_lead && data.team_load && 'lg:grid-cols-2')}>
        <SectionCard
          title={data.is_lead ? 'My requests' : 'My work today'}
          description="Requests you have taken, soonest delivery first."
          actionHref={`${queue}?mine=MINE`}
          actionLabel="All mine"
          flush
        >
          {data.my_requests.length ? (
            <ul className="divide-y">
              {data.my_requests.map((item) => (
                <li key={item.id} className="flex items-center gap-3 px-4 py-2.5 text-sm">
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium text-heading">
                      {item.booking_number ?? kindLabels[item.kind]}
                    </span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {kindLabels[item.kind]} · {item.customer_name ?? '—'}
                      {item.vehicle ? ` · ${item.vehicle}` : ''}
                    </span>
                  </span>
                  <span
                    className={cn('text-xs tabular-nums', item.late && 'font-medium text-rose-700')}
                  >
                    {item.late ? 'Late · ' : ''}
                    {shortDate(item.due)}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <div className="flex items-center gap-3 px-4 py-4 text-sm text-muted-foreground">
              <ClipboardList className="size-5 shrink-0 text-slate-400" />
              <span>
                You have no open requests.{' '}
                <Link href={`${queue}?mine=UNCLAIMED`} className="font-medium text-primary">
                  Take one from the queue
                </Link>
                {requests.unclaimed ? ` (${requests.unclaimed} waiting).` : '.'}
              </span>
            </div>
          )}
        </SectionCard>

        {data.is_lead && data.team_load ? (
          <SectionCard
            title="Team load"
            description="Open requests per person, so work can be shared out."
            flush
          >
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Person</TableHead>
                  <TableHead className="text-right">Open</TableHead>
                  <TableHead className="text-right">Late</TableHead>
                  <TableHead className="text-right">Done, 30 days</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.team_load.map((person) => (
                  <TableRow key={person.user_id}>
                    <TableCell className="text-heading">{person.name}</TableCell>
                    <TableCell className="text-right tabular-nums">{person.open}</TableCell>
                    <TableCell
                      className={cn(
                        'text-right tabular-nums',
                        person.late > 0 && 'font-medium text-rose-700',
                      )}
                    >
                      {person.late}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{person.done_30d}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </SectionCard>
        ) : null}
      </div>
    </div>
  );
}

export function OrdersCard({
  orders,
  role,
  className,
}: {
  orders: InventoryDashboardWork['orders'];
  role: string;
  className?: string;
}) {
  const href = `/${role}/vehicle-inventory?view=orders`;
  return (
    <SectionCard
      title="Cars on order"
      description="Ordered from the OEM or supplier, not yet in the yard."
      actionHref={href}
      actionLabel="All orders"
      className={className}
    >
      <div className="grid grid-cols-2 gap-2 xl:grid-cols-4">
        <StatTile
          label="On the way"
          value={orders.on_the_way}
          icon={Truck}
          tone="blue"
          hint={`${orders.open_orders} order${orders.open_orders === 1 ? '' : 's'}`}
        />
        <StatTile
          label="Due this week"
          value={orders.due_this_week}
          icon={CalendarClock}
          tone="cyan"
        />
        <StatTile label="Late" value={orders.late} icon={BadgeAlert} tone="rose" alert />
        <StatTile
          label="For customers"
          value={orders.for_bookings}
          icon={UserRound}
          tone="violet"
        />
      </div>
      {orders.next.length ? (
        <ul className="mt-3 divide-y rounded-lg border border-slate-200/90">
          {orders.next.map((order) => (
            <li key={order.id} className="flex items-center gap-3 px-3 py-2 text-sm">
              <PackageSearch className="size-4 shrink-0 text-slate-400" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-heading">
                  {order.vehicle}
                  {order.color ? ` · ${order.color}` : ''}
                </span>
                <span className="block truncate text-xs text-muted-foreground">
                  {order.order_number} · {order.due_quantity} car
                  {order.due_quantity === 1 ? '' : 's'}
                  {order.booking_number ? ` · for ${order.booking_number}` : ''}
                </span>
              </span>
              <span
                className={cn(
                  'shrink-0 text-xs tabular-nums',
                  order.late ? 'font-medium text-rose-700' : 'text-heading-soft',
                )}
              >
                {order.late ? 'Late · ' : order.status === 'DISPATCHED' ? 'Dispatched · ' : ''}
                {shortDate(order.expected_at)}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-3 text-sm text-muted-foreground">Nothing on order.</p>
      )}
    </SectionCard>
  );
}

export function FleetTab({ data }: { data: InventoryDashboardWork }) {
  const fleet = data.fleet;
  const checks: Array<{
    label: string;
    count: number;
    icon: LucideIcon;
    tone: MeterTone;
    detail: string;
  }> = [
    {
      label: 'Damaged',
      count: fleet.damaged,
      icon: ShieldAlert,
      tone: 'bad',
      detail: 'Off the road until repaired',
    },
    {
      label: 'In service',
      count: fleet.in_service,
      icon: Wrench,
      tone: 'warn',
      detail: 'At the workshop',
    },
    {
      label: 'Needs cleaning',
      count: fleet.needs_cleaning,
      icon: Sparkles,
      tone: 'warn',
      detail: 'Clean before the next drive',
    },
    {
      label: 'Insurance due in 30 days',
      count: fleet.insurance_due,
      icon: FileWarning,
      tone: 'bad',
      detail: 'Renew before it lapses',
    },
    {
      label: 'PUC due in 30 days',
      count: fleet.puc_due,
      icon: FileWarning,
      tone: 'bad',
      detail: 'Pollution certificate expiring',
    },
    {
      label: 'Service due',
      count: fleet.service_due,
      icon: Wrench,
      tone: 'warn',
      detail: 'Within 14 days or 500 km',
    },
    {
      label: 'Papers missing',
      count: fleet.papers_missing,
      icon: KeyRound,
      tone: 'muted',
      detail: 'No registration, insurance or PUC date recorded',
    },
  ];
  return (
    <SectionCard
      title="Test-drive fleet"
      description="Demo cars: condition, papers and what is due. Each check is out of the whole fleet."
    >
      <div className="grid grid-cols-2 gap-2 xl:grid-cols-4">
        <StatTile label="Fleet cars" value={fleet.total} icon={CarFront} tone="blue" />
        <StatTile
          label="Ready"
          value={fleet.ready}
          icon={CheckCircle2}
          tone="emerald"
          hint="Clean, papers in date"
        />
        <StatTile label="On a drive now" value={fleet.on_drive_now} icon={Truck} tone="cyan" />
        <StatTile
          label="Drives today"
          value={fleet.drives_today}
          icon={CalendarClock}
          tone="violet"
        />
      </div>
      <div className="mt-4 grid gap-x-6 gap-y-3 md:grid-cols-2">
        {checks.map((check) => (
          <Meter
            key={check.label}
            label={check.label}
            part={check.count}
            whole={fleet.total}
            tone={check.count > 0 ? check.tone : 'good'}
            icon={check.icon}
            valueText={`${check.count} of ${fleet.total}`}
            detail={check.detail}
          />
        ))}
      </div>
    </SectionCard>
  );
}
