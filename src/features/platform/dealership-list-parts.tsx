'use client';

import { Coins, ExternalLink, Headset, MapPin, Moon, PlugZap, UsersRound } from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { StatusBadge } from '@/components/shared/status-badge';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { formatDateTime } from '@/lib/format';
import { cn } from '@/lib/utils';
import type { DealershipRecord } from './dealership-api';
import { FailingConnections } from './failing-connections';

// Parts of the Dealerships list (AGENTS.md §54.10 §10-11). Kept plain on purpose: the owner
// styles them later; what matters here is that every signal is shown and every link works.

const healthColour: Record<DealershipRecord['health'], string> = {
  RED: 'bg-rose-500',
  AMBER: 'bg-amber-500',
  GREEN: 'bg-emerald-500',
  NONE: 'bg-slate-400',
};
const healthPill: Record<DealershipRecord['health'], string> = {
  RED: 'bg-rose-50 text-rose-700',
  AMBER: 'bg-amber-50 text-amber-700',
  GREEN: 'bg-emerald-50 text-emerald-700',
  NONE: 'bg-slate-100 text-slate-600',
};
const healthShortLabel: Record<DealershipRecord['health'], string> = {
  RED: 'Urgent',
  AMBER: 'Needs look',
  GREEN: 'Healthy',
  NONE: 'Not live',
};
const healthLabel: Record<DealershipRecord['health'], string> = {
  RED: 'Needs you now',
  AMBER: 'Needs a look',
  GREEN: 'Healthy',
  NONE: 'Not live yet',
};

export function HealthBadge({ record }: { record: DealershipRecord }) {
  const title = record.health_reasons.length
    ? `${healthLabel[record.health]}: ${record.health_reasons.join(' · ')}`
    : healthLabel[record.health];
  return (
    <span
      title={title}
      className={cn(
        'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold leading-none',
        healthPill[record.health],
      )}
    >
      <span className={cn('size-1.5 shrink-0 rounded-full', healthColour[record.health])} />
      {healthShortLabel[record.health]}
    </span>
  );
}

/** Eight weeks of leads as a compact trend line; omitted when zero so quiet rows stay clean. */
export function Sparkline({ values }: { values: number[] }) {
  if (!values.some((value) => value > 0)) return null;
  const max = Math.max(1, ...values);
  const width = 48;
  const height = 16;
  const step = values.length > 1 ? width / (values.length - 1) : width;
  const points = values
    .map(
      (value, index) =>
        `${(index * step).toFixed(1)},${(height - (value / max) * height).toFixed(1)}`,
    )
    .join(' ');
  return (
    <span title="8-week lead trend" className="rounded bg-blue-50/60 px-1 py-0.5">
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
        <polyline points={points} fill="none" strokeWidth="1.75" className="stroke-blue-600" />
      </svg>
    </span>
  );
}

export function UsageCell({ record }: { record: DealershipRecord }) {
  return (
    <div className="flex items-center gap-2">
      <div className="text-[11px] leading-4">
        <p className="text-heading-soft">
          <span className="font-semibold tabular-nums text-heading">{record.active_users_7d}</span>{' '}
          active · 7d
        </p>
        <p className="text-muted-foreground">
          <span className="tabular-nums">{record.leads_30d.toLocaleString('en-IN')}</span> leads ·
          30d
        </p>
      </div>
      <Sparkline values={record.leads_weekly} />
    </div>
  );
}

function LimitBar({ label, used, limit }: { label: string; used: number; limit: number | null }) {
  const share = limit ? Math.min(100, (used / limit) * 100) : 0;
  return (
    <div className="w-24 text-[11px] leading-4">
      <p className="flex justify-between gap-1.5">
        <span className="text-muted-foreground">{label}</span>
        <span
          className="font-medium tabular-nums text-heading-soft"
          title={limit ? `${used} of ${limit}` : `${used} (Unlimited)`}
        >
          {used}
          <span className="font-normal text-muted-foreground">{limit ? `/${limit}` : '/∞'}</span>
        </span>
      </p>
      {limit ? (
        <Progress
          value={Math.max(2, share)}
          className="mt-1 h-1.5"
          indicatorClassName={
            share >= 100 ? 'bg-rose-500' : share >= 85 ? 'bg-amber-500' : 'bg-blue-500'
          }
        />
      ) : null}
    </div>
  );
}

export function SeatsCell({ record }: { record: DealershipRecord }) {
  return (
    <div className="space-y-1.5">
      <LimitBar label="Users" used={record.user_count} limit={record.max_users} />
      <LimitBar label="Branches" used={record.branch_count} limit={record.max_branches} />
    </div>
  );
}

export function creditTone(record: DealershipRecord) {
  if (record.credit_balance <= 0) return 'bg-rose-500';
  if (record.credit_balance < record.low_credit_threshold) return 'bg-amber-500';
  return 'bg-emerald-500';
}

const walletStatuses = new Set(['ACTIVE', 'SUPPORT_MAINTENANCE', 'SUSPENDED']);

export function CreditsCell({ record, max }: { record: DealershipRecord; max: number }) {
  // Before approval a dealership has no wallet yet; "0 Empty" in red read like a problem.
  if (!walletStatuses.has(record.status) && record.credit_balance <= 0)
    return (
      <span className="block w-22 text-xs text-muted-foreground" title="No Credits until approved">
        —
      </span>
    );
  const empty = record.credit_balance <= 0;
  const low = !empty && record.credit_balance < record.low_credit_threshold;
  return (
    <Link
      href={`/super-admin/credits-usage/${record.id}`}
      className="group block w-22 hover:underline"
    >
      <div className="flex items-baseline justify-between gap-1.5">
        <span
          className={cn(
            'text-xs font-semibold tabular-nums',
            empty ? 'text-rose-700' : low ? 'text-amber-700' : 'text-heading',
          )}
        >
          {record.credit_balance.toLocaleString('en-IN')}
        </span>
        {empty ? (
          <span className="text-[10px] font-medium text-rose-600">Empty</span>
        ) : low ? (
          <span className="text-[10px] font-medium text-amber-600">Low</span>
        ) : null}
      </div>
      <Progress
        value={Math.max(2, (Math.max(0, record.credit_balance) / Math.max(1, max)) * 100)}
        className="mt-1 h-1.5"
        indicatorClassName={creditTone(record)}
      />
    </Link>
  );
}

export function PlanCell({ record }: { record: DealershipRecord }) {
  return (
    <div className="leading-4">
      {record.plan ? (
        <p className="text-xs font-semibold text-heading">{record.plan.name}</p>
      ) : (
        <p className="text-xs font-semibold text-amber-700">No plan</p>
      )}
      <p className="mt-0.5 text-[11px] text-muted-foreground">
        {record.module_count} {record.module_count === 1 ? 'module' : 'modules'}
      </p>
    </div>
  );
}

export function StatusCell({ record }: { record: DealershipRecord }) {
  const onboarding = record.onboarding;
  const issueText =
    !onboarding &&
    (record.health === 'RED' || record.health === 'AMBER') &&
    record.health_reasons[0]
      ? record.health_reasons[0]
      : null;
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-1.5">
        <StatusBadge value={record.status} />
        <HealthBadge record={record} />
      </div>
      {onboarding ? (
        <div className="w-28 text-[11px] text-muted-foreground">
          <p className="tabular-nums">
            Step {onboarding.steps_done}/{onboarding.steps_total} · docs{' '}
            {onboarding.documents_uploaded}/{onboarding.documents_required}
          </p>
          <Progress
            value={Math.max(2, (onboarding.steps_done / Math.max(1, onboarding.steps_total)) * 100)}
            className="mt-1 h-1.5"
            indicatorClassName="bg-blue-500"
          />
        </div>
      ) : issueText ? (
        <p
          title={record.health_reasons.join(' · ')}
          className={cn(
            'max-w-[140px] truncate text-[10px] font-medium',
            record.health === 'RED' ? 'text-rose-600' : 'text-amber-700',
          )}
        >
          {issueText}
        </p>
      ) : null}
    </div>
  );
}

function PeekRow({
  icon: Icon,
  label,
  children,
}: {
  icon: typeof Coins;
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="flex gap-3 border-b border-slate-100 py-3 last:border-0">
      <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <p className="text-[11px] font-medium text-muted-foreground">{label}</p>
        <div className="mt-0.5 text-xs text-heading-soft">{children}</div>
      </div>
    </div>
  );
}

/** Row click on Dealerships: right-side detail slide-over with pinned action bar. */
export function DealershipPeekSheet({
  record,
  onOpenChange,
  actions,
}: {
  record: DealershipRecord | null;
  onOpenChange: (open: boolean) => void;
  actions?: ReactNode;
}) {
  return (
    <Sheet open={Boolean(record)} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="flex h-full w-full flex-col bg-white p-0 sm:max-w-lg">
        {record ? (
          <>
            <SheetHeader className="border-b border-slate-100 px-6 py-4">
              <SheetTitle className="truncate text-base text-heading">{record.name}</SheetTitle>
              <SheetDescription className="flex flex-wrap items-center gap-1.5 pt-1 text-xs">
                <StatusBadge value={record.status} />
                <HealthBadge record={record} />
                <span className="font-mono text-[11px] text-muted-foreground">{record.slug}</span>
              </SheetDescription>
            </SheetHeader>
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-4">
              <div
                className={cn(
                  'rounded-xl border p-3.5 text-xs',
                  record.health === 'RED' && 'border-rose-200 bg-rose-50/70 text-rose-900',
                  record.health === 'AMBER' && 'border-amber-200 bg-amber-50/70 text-amber-900',
                  record.health === 'GREEN' &&
                    'border-emerald-200 bg-emerald-50/70 text-emerald-900',
                  record.health === 'NONE' && 'border-slate-200 bg-slate-50/70 text-heading-soft',
                )}
              >
                <p className="font-semibold">{healthLabel[record.health]}</p>
                {record.health_reasons.length ? (
                  <ul className="mt-1 list-disc space-y-0.5 pl-4">
                    {record.health_reasons.map((reason) => (
                      <li key={reason}>{reason}</li>
                    ))}
                  </ul>
                ) : (
                  <p className="mt-0.5 text-muted-foreground">Nothing needs attention.</p>
                )}
              </div>
              <div className="rounded-xl border border-slate-200/80 bg-slate-50/40 px-4">
                <PeekRow icon={UsersRound} label="Business Owner">
                  {record.owner ? (
                    <>
                      <p className="font-semibold text-heading">{record.owner.full_name}</p>
                      <p className="text-[11px] text-muted-foreground">
                        {record.owner.email}
                        {record.owner.phone ? ` · ${record.owner.phone}` : ''}
                      </p>
                    </>
                  ) : (
                    'Not assigned'
                  )}
                </PeekRow>
                <PeekRow icon={MapPin} label="Location">
                  {[record.city, record.state].filter(Boolean).join(', ') || 'Not given'}
                </PeekRow>
                <PeekRow icon={UsersRound} label="Seats">
                  <SeatsCell record={record} />
                </PeekRow>
                <PeekRow icon={Coins} label="Plan and Credits">
                  <PlanCell record={record} />
                  <div className="mt-2">
                    <CreditsCell
                      record={record}
                      max={Math.max(record.credit_balance, record.low_credit_threshold * 4)}
                    />
                  </div>
                </PeekRow>
                <PeekRow icon={Moon} label="Usage">
                  <UsageCell record={record} />
                  <p className="mt-1.5 text-[11px] text-muted-foreground">
                    Last sign-in{' '}
                    {record.last_sign_in_at ? formatDateTime(record.last_sign_in_at) : 'never'} ·
                    last activity{' '}
                    {record.last_activity_at ? formatDateTime(record.last_activity_at) : 'none yet'}
                  </p>
                </PeekRow>
                <PeekRow icon={PlugZap} label="Connections">
                  <FailingConnections record={record} />
                </PeekRow>
                {record.onboarding ? (
                  <PeekRow icon={Headset} label="Onboarding">
                    <StatusCell record={record} />
                  </PeekRow>
                ) : null}
              </div>
            </div>
            <SheetFooter className="items-center border-t border-slate-100 bg-slate-50/60 px-6 py-3.5 sm:justify-between">
              <div className="flex flex-wrap items-center gap-2">
                <Button asChild size="sm">
                  <Link href={`/super-admin/dealerships/${record.id}`}>
                    Open dealership <ExternalLink className="size-3.5" />
                  </Link>
                </Button>
                <Button asChild size="sm" variant="outline" className="bg-white">
                  <Link href={`/super-admin/credits-usage/${record.id}`}>Credits</Link>
                </Button>
                {record.status === 'UNDER_REVIEW' ? (
                  <Button asChild size="sm" variant="outline" className="bg-white">
                    <Link
                      href={`/super-admin/onboarding-reviews?q=${encodeURIComponent(record.name)}`}
                    >
                      Review
                    </Link>
                  </Button>
                ) : null}
              </div>
              {actions}
            </SheetFooter>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

function csvCell(value: unknown) {
  const text = value === null || value === undefined ? '' : String(value);
  // Leading = + - @ would run as a formula in Excel; prefix them so the file stays data.
  const safe = /^[=+\-@]/.test(text) ? `'${text}` : text;
  return /[",\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/** The filtered list as CSV, downloaded in the browser; no file is stored anywhere. */
export function downloadDealershipCsv(rows: DealershipRecord[]) {
  const header = [
    'Dealership',
    'Slug',
    'Status',
    'Health',
    'Reasons',
    'Owner',
    'Owner email',
    'Owner phone',
    'City',
    'State',
    'Plan',
    'Users',
    'User limit',
    'Branches',
    'Branch limit',
    'Active users 7d',
    'Leads 30d',
    'Credits',
    'Failing connections',
    'Last sign-in',
    'Last activity',
    'Created',
  ];
  const lines = rows.map((row) =>
    [
      row.name,
      row.slug,
      row.status,
      row.health,
      row.health_reasons.join('; '),
      row.owner?.full_name,
      row.owner?.email,
      row.owner?.phone,
      row.city,
      row.state,
      row.plan?.name ?? 'No plan',
      row.user_count,
      row.max_users,
      row.branch_count,
      row.max_branches,
      row.active_users_7d,
      row.leads_30d,
      row.credit_balance,
      row.failing_connections,
      row.last_sign_in_at,
      row.last_activity_at,
      row.created_at,
    ]
      .map(csvCell)
      .join(','),
  );
  const blob = new Blob([[header.join(','), ...lines].join('\n')], {
    type: 'text/csv;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `dealerships-${new Date().toISOString().slice(0, 10)}.csv`;
  link.click();
  URL.revokeObjectURL(url);
}
