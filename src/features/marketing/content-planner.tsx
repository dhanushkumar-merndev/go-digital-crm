'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ChevronDown, ChevronLeft, ChevronRight, Plus, Send, Sparkles } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useMemo, useState, type DragEvent } from 'react';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useObjectImageUrls } from '@/lib/media-urls';
import { Skeleton } from '@/components/ui/skeleton';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import type { PageSpec } from '@/lib/domain';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  fetchContentCalendar,
  planStatusLabels,
  platformLabels,
  reschedulePostGroup,
  type CalendarItem,
  type PostGroup,
} from './marketing-desk-api';
import { istDate, PostPicture, useMarketingAction } from './marketing-desk-shared';
import { PostComposer, type ComposerSeed } from './post-composer';
import { PostGroupSheet } from './post-group-sheet';

// The Content Planner (owner plan 2026-12-17, Publer-style): every post, bulk send, drip start and
// occasion on one month or week calendar. Drag a post to another day to move it (an Executive
// moving an approved post sends it to the Manager again). Festivals carry a ready idea.

const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function addDays(day: string, count: number) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
}

/** Monday on or before the day. */
function weekStart(day: string) {
  const date = new Date(`${day}T00:00:00Z`);
  return addDays(day, -((date.getUTCDay() + 6) % 7));
}

function istParts(iso: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(iso));
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? '';
  return {
    day: `${part('year')}-${part('month')}-${part('day')}`,
    time: `${part('hour')}:${part('minute')}`,
  };
}

const chipTone: Record<string, string> = {
  PENDING_APPROVAL: 'border-amber-200 bg-amber-50 text-amber-800',
  APPROVED: 'border-blue-200 bg-blue-50 text-blue-800',
  SCHEDULED: 'border-blue-200 bg-blue-50 text-blue-800',
  PUBLISH_REQUESTED: 'border-blue-200 bg-blue-50 text-blue-800',
  QUEUED: 'border-blue-200 bg-blue-50 text-blue-800',
  PUBLISHING: 'border-violet-200 bg-violet-50 text-violet-800',
  RUNNING: 'border-violet-200 bg-violet-50 text-violet-800',
  PUBLISHED: 'border-emerald-200 bg-emerald-50 text-emerald-800',
  COMPLETED: 'border-emerald-200 bg-emerald-50 text-emerald-800',
  ACTIVE: 'border-emerald-200 bg-emerald-50 text-emerald-800',
  PARTLY_PUBLISHED: 'border-orange-200 bg-orange-50 text-orange-800',
  FAILED: 'border-rose-200 bg-rose-50 text-rose-800',
  REJECTED: 'border-rose-200 bg-rose-50 text-rose-800',
  DRAFT: 'border-slate-200 bg-white text-slate-700',
};

/** The new time for a post dropped on a day: same clock time; today at a past time is half an hour from now. */
function dropMoment(day: string, time: string) {
  const at = `${day}T${time}:00+05:30`;
  return new Date(at).getTime() < Date.now()
    ? new Date(Date.now() + 30 * 60_000).toISOString()
    : at;
}

export function ContentPlanner({ spec, role }: { spec: PageSpec; role: string }) {
  const session = useWorkspaceSession();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const today = istDate();
  const [mode, setMode] = useState<'MONTH' | 'WEEK'>(
    searchParams.get('view') === 'week' ? 'WEEK' : 'MONTH',
  );
  const [anchor, setAnchor] = useState(today);
  const [openGroup, setOpenGroup] = useState<string | null>(searchParams.get('group'));
  // `?new=post&day=` (the Dashboard's "+ Plan a post") opens the composer on that day.
  const [composer, setComposer] = useState<ComposerSeed | null>(() => {
    if (searchParams.get('new') !== 'post') return null;
    const day = searchParams.get('day');
    return {
      date: day && /^\d{4}-\d{2}-\d{2}$/.test(day) && day >= today ? day : addDays(today, 1),
    };
  });
  const [dragOver, setDragOver] = useState<string | null>(null);
  const [platformFilter, setPlatformFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('ALL');
  // The Executive starts on their own work; the Manager sees everyone's.
  const [personFilter, setPersonFilter] = useState<'ALL' | 'MINE' | null>(null);

  const { from, to, month } = useMemo(() => {
    if (mode === 'WEEK') {
      const start = weekStart(anchor);
      return { from: start, to: addDays(start, 6), month: anchor.slice(0, 7) };
    }
    const first = `${anchor.slice(0, 7)}-01`;
    const start = weekStart(first);
    return { from: start, to: addDays(start, 41), month: anchor.slice(0, 7) };
  }, [anchor, mode]);

  const calendar = useQuery({
    queryKey: ['marketing-desk', 'calendar', ...workspaceQueryScope(session), from, to],
    queryFn: ({ signal }) => fetchContentCalendar({ from, to }, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const move = useMarketingAction(reschedulePostGroup, (_, result) =>
    result.status === 'PENDING_APPROVAL' ? 'Moved; sent to the Manager again' : 'Moved',
  );

  const person = personFilter ?? (calendar.data?.is_lead === false ? 'MINE' : 'ALL');
  const byDay = useMemo(() => {
    const map = new Map<string, CalendarItem[]>();
    const viewerId = calendar.data?.viewer_id;
    const visible = (calendar.data?.items ?? []).filter((item) => {
      if (item.kind === 'OCCASION') return platformFilter === 'ALL' && statusFilter === 'ALL';
      if (person === 'MINE' && item.created_by !== viewerId) return false;
      if (
        platformFilter !== 'ALL' &&
        !(item.platforms ?? []).includes(platformFilter) &&
        item.channel !== platformFilter
      )
        return false;
      return statusFilter === 'ALL' || statusGroups[statusFilter].includes(item.status ?? 'DRAFT');
    });
    for (const item of visible) {
      const key = item.kind === 'OCCASION' && item.date ? item.date : istParts(item.at).day;
      map.set(key, [...(map.get(key) ?? []), item]);
    }
    return map;
  }, [calendar.data, person, platformFilter, statusFilter]);

  const data = calendar.data;
  const isLead = data?.is_lead ?? false;
  const pictures = useObjectImageUrls(
    (data?.items ?? []).map((item) => item.picture_file_id ?? null),
  );
  const viewer = data?.viewer_id;
  const days = Array.from({ length: mode === 'WEEK' ? 7 : 42 }, (_, index) => addDays(from, index));
  const monthLabel = new Date(`${month}-01T00:00:00Z`).toLocaleDateString('en-IN', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });

  const setView = (next: 'MONTH' | 'WEEK') => {
    setMode(next);
    const params = new URLSearchParams(searchParams.toString());
    params.set('view', next.toLowerCase());
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  };
  const step = (direction: number) => {
    if (mode === 'WEEK') setAnchor(addDays(anchor, 7 * direction));
    else {
      const date = new Date(`${month}-01T00:00:00Z`);
      date.setUTCMonth(date.getUTCMonth() + direction);
      setAnchor(date.toISOString().slice(0, 10));
    }
  };
  const canDrag = (item: CalendarItem) =>
    item.kind === 'POST' &&
    !['PUBLISHED', 'PARTLY_PUBLISHED', 'PUBLISHING', 'FAILED', 'REJECTED', 'CANCELLED'].includes(
      item.status ?? '',
    ) &&
    (isLead || item.created_by === viewer);
  const drop = (day: string, event: DragEvent) => {
    event.preventDefault();
    setDragOver(null);
    const raw = event.dataTransfer.getData('application/x-post-group');
    if (!raw || day < today) return;
    const item = JSON.parse(raw) as { id: string; version: number; at: string };
    if (istParts(item.at).day === day) return;
    move.mutate({
      groupId: item.id,
      version: item.version,
      at: dropMoment(day, istParts(item.at).time),
    });
  };
  const openItem = (item: CalendarItem) => {
    if (item.kind === 'POST') setOpenGroup(item.id);
    else if (item.kind === 'BULK') router.push(`/${role}/bulk-campaigns`);
    else if (item.kind === 'DRIP') router.push(`/${role}/drip-campaigns`);
    else if (item.kind === 'OCCASION')
      setComposer({
        date: item.date && item.date >= today ? item.date : addDays(today, 1),
        occasionId: item.id,
        title: `${item.title} post`,
      });
  };

  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        actions={
          <>
            {data && data.approvals_waiting > 0 ? (
              <Link
                href={`/${role}/approvals`}
                className="text-xs font-medium text-amber-700 hover:underline"
              >
                Waiting for approval: {data.approvals_waiting}
              </Link>
            ) : null}
            {data && data.sent_back > 0 ? (
              <button
                type="button"
                onClick={() => {
                  setPersonFilter('MINE');
                  setStatusFilter('PROBLEM');
                }}
                className="text-xs font-medium text-rose-700 hover:underline"
              >
                Sent back to you: {data.sent_back}
              </button>
            ) : null}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button>
                  <Plus className="size-4" />
                  New
                  <ChevronDown className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => setComposer({ date: addDays(today, 1) })}>
                  <Plus className="size-4" />
                  New post
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() =>
                    router.push(`/${role}/bulk-campaigns?new=1&day=${addDays(today, 1)}`)
                  }
                >
                  <Send className="size-4" />
                  Bulk send (WhatsApp, email or SMS)
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        }
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Button size="icon" variant="outline" aria-label="Previous" onClick={() => step(-1)}>
            <ChevronLeft className="size-4" />
          </Button>
          <Button size="sm" variant="outline" onClick={() => setAnchor(today)}>
            Today
          </Button>
          <Button size="icon" variant="outline" aria-label="Next" onClick={() => step(1)}>
            <ChevronRight className="size-4" />
          </Button>
          <h2 className="ml-2 text-sm font-semibold text-heading">
            {mode === 'WEEK'
              ? `Week of ${new Date(`${from}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' })}`
              : monthLabel}
          </h2>
        </div>
        <div className="flex items-center gap-3">
          <div
            className="flex rounded-md border border-slate-200 bg-white p-0.5"
            role="tablist"
            aria-label="Calendar view"
          >
            {(['MONTH', 'WEEK'] as const).map((value) => (
              <button
                key={value}
                type="button"
                role="tab"
                aria-selected={mode === value}
                onClick={() => setView(value)}
                className={cn(
                  'rounded px-2.5 py-1 text-xs font-medium',
                  mode === value ? 'bg-blue-50 text-blue-700' : 'text-heading-soft',
                )}
              >
                {value === 'MONTH' ? 'Month' : 'Week'}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="sales-consultant-list-card flex flex-wrap items-end gap-3 rounded-xl border border-slate-200/90 bg-white px-4 py-3">
        <PlannerFilter
          label="Platform"
          value={platformFilter}
          onChange={setPlatformFilter}
          options={[
            ['ALL', 'Every platform'],
            ...Object.entries(platformLabels),
            ['EMAIL', 'Email send'],
            ['WHATSAPP', 'WhatsApp send'],
            ['SMS', 'SMS send'],
          ]}
        />
        <PlannerFilter
          label="Status"
          value={statusFilter}
          onChange={(value) => setStatusFilter(value as StatusFilter)}
          options={Object.entries(statusFilterLabels)}
        />
        <PlannerFilter
          label="Whose"
          value={person}
          onChange={(value) => setPersonFilter(value as 'ALL' | 'MINE')}
          options={[
            ['ALL', 'Everyone'],
            ['MINE', 'Mine'],
          ]}
        />
        {platformFilter !== 'ALL' || statusFilter !== 'ALL' || personFilter !== null ? (
          <Button
            size="sm"
            variant="ghost"
            className="h-8"
            onClick={() => {
              setPlatformFilter('ALL');
              setStatusFilter('ALL');
              setPersonFilter(null);
            }}
          >
            Clear filters
          </Button>
        ) : null}
        <Legend />
      </div>
      {calendar.isError ? (
        <ErrorState
          title="The calendar could not be loaded"
          description="Try again. If it keeps failing, your marketing permission may have changed."
          reference="GDM-MARKETING-CALENDAR"
          onRetry={() => void calendar.refetch()}
          retrying={calendar.isFetching}
        />
      ) : !data ? (
        <Skeleton className="h-[640px] rounded-xl" />
      ) : (
        <div className="overflow-hidden rounded-xl border border-slate-200/90 bg-white">
          <div className="overflow-x-auto">
            <div className="min-w-[840px]">
              <div className="grid grid-cols-7 border-b bg-slate-50 text-xs font-semibold uppercase tracking-wide text-heading-soft">
                {weekdays.map((day) => (
                  <div key={day} className="px-2 py-2">
                    {day}
                  </div>
                ))}
              </div>
              <div className="grid grid-cols-7">
                {days.map((day) => {
                  const items = byDay.get(day) ?? [];
                  const outside = mode === 'MONTH' && day.slice(0, 7) !== month;
                  const past = day < today;
                  const shown = mode === 'WEEK' ? items : items.slice(0, 4);
                  return (
                    <div
                      key={day}
                      data-day={day}
                      onDragOver={(event) => {
                        if (past) return;
                        event.preventDefault();
                        setDragOver(day);
                      }}
                      onDragLeave={() =>
                        setDragOver((current) => (current === day ? null : current))
                      }
                      onDrop={(event) => drop(day, event)}
                      className={cn(
                        'group relative border-b border-r border-slate-100 p-1.5',
                        mode === 'WEEK' ? 'min-h-[420px]' : 'min-h-[118px]',
                        outside && 'bg-slate-50/60',
                        dragOver === day && 'bg-blue-50/70 ring-1 ring-inset ring-blue-300',
                      )}
                    >
                      <div className="mb-1 flex items-center justify-between">
                        <span
                          className={cn(
                            'grid size-6 place-items-center rounded-full text-xs tabular-nums',
                            day === today
                              ? 'bg-blue-600 font-semibold text-white'
                              : outside
                                ? 'text-slate-400'
                                : 'text-heading-soft',
                          )}
                        >
                          {Number(day.slice(8))}
                        </span>
                        {!past ? (
                          <button
                            type="button"
                            aria-label={`New post on ${day}`}
                            onClick={() => setComposer({ date: day })}
                            className="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-blue-700"
                          >
                            <Plus className="size-3.5" />
                          </button>
                        ) : null}
                      </div>
                      <div className="space-y-1">
                        {shown.map((item) => (
                          <CalendarChip
                            key={`${item.kind}:${item.id}`}
                            item={item}
                            pictureUrl={
                              item.picture_file_id ? pictures.data?.[item.picture_file_id] : null
                            }
                            draggable={canDrag(item) && !past}
                            onOpen={() => openItem(item)}
                          />
                        ))}
                        {items.length > shown.length ? (
                          <button
                            type="button"
                            onClick={() => {
                              setAnchor(day);
                              setView('WEEK');
                            }}
                            className="text-xs font-medium text-blue-700 hover:underline"
                          >
                            +{items.length - shown.length} more
                          </button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        Times are India time. Drag a post to another day to move it
        {isLead ? '.' : '; moving an approved post sends it to the Manager again.'} Click a festival
        to plan a post for it.
      </p>
      {openGroup ? (
        <PostGroupSheet
          groupId={openGroup}
          onClose={() => {
            setOpenGroup(null);
            if (searchParams.get('group')) router.replace(pathname, { scroll: false });
          }}
          onEdit={(group: PostGroup) => {
            setOpenGroup(null);
            setComposer({ group });
          }}
        />
      ) : null}
      {composer ? (
        <PostComposer
          seed={composer}
          isLead={isLead}
          onClose={() => {
            setComposer(null);
            if (searchParams.get('new')) router.replace(pathname, { scroll: false });
          }}
          onSaved={(groupId) => {
            setComposer(null);
            setOpenGroup(groupId);
            if (searchParams.get('new')) router.replace(pathname, { scroll: false });
          }}
        />
      ) : null}
    </PageShell>
  );
}

function CalendarChip({
  item,
  draggable,
  onOpen,
  pictureUrl,
}: {
  item: CalendarItem;
  draggable: boolean;
  onOpen: () => void;
  pictureUrl: string | null | undefined;
}) {
  if (item.kind === 'OCCASION')
    return (
      <button
        type="button"
        onClick={onOpen}
        title={item.idea ?? undefined}
        className="flex w-full items-center gap-1 truncate rounded border border-dashed border-fuchsia-200 bg-fuchsia-50 px-1.5 py-0.5 text-left text-xs font-medium text-fuchsia-800 hover:bg-fuchsia-100"
      >
        <Sparkles className="size-3 shrink-0" />
        <span className="truncate">{item.title}</span>
      </button>
    );
  const status = item.status ?? 'DRAFT';
  const time = istParts(item.at).time;
  const what =
    item.kind === 'BULK'
      ? `${item.channel ?? ''} send`
      : item.kind === 'DRIP'
        ? 'Drip start'
        : (item.platforms ?? []).map((platform) => platformLabels[platform] ?? platform).join(', ');
  return (
    <button
      type="button"
      draggable={draggable}
      onDragStart={(event) => {
        event.dataTransfer.setData(
          'application/x-post-group',
          JSON.stringify({ id: item.id, version: item.version, at: item.at }),
        );
        event.dataTransfer.effectAllowed = 'move';
      }}
      onClick={onOpen}
      aria-label={`${item.title}, ${planStatusLabels[status] ?? status}`}
      title={`${item.title} · ${planStatusLabels[status] ?? status} · ${what}${item.created_by_name ? ` · by ${item.created_by_name}` : ''}`}
      className={cn(
        'flex w-full items-center gap-1.5 rounded border px-1.5 py-1 text-left text-xs leading-tight',
        chipTone[status] ?? chipTone.DRAFT,
        draggable && 'cursor-grab active:cursor-grabbing',
        item.kind === 'SINGLE_POST' && 'cursor-default',
      )}
    >
      {item.kind === 'POST' || item.kind === 'SINGLE_POST' ? (
        <PostPicture url={pictureUrl} size={24} label={item.title} />
      ) : null}
      <span className="min-w-0 flex-1">
        <span className="block truncate">
          <span className="font-semibold tabular-nums">{item.scheduled ? time : ''}</span>{' '}
          <span className="font-medium">{item.title}</span>
        </span>
        <span className="block truncate opacity-75">
          {planStatusLabels[status] ?? status} · {what}
        </span>
      </span>
    </button>
  );
}

function Legend() {
  const rows: Array<[string, string]> = [
    ['Waiting', chipTone.PENDING_APPROVAL],
    ['Scheduled', chipTone.SCHEDULED],
    ['Published', chipTone.PUBLISHED],
    ['Failed / not approved', chipTone.FAILED],
    ['Festival / launch', 'border-dashed border-fuchsia-200 bg-fuchsia-50 text-fuchsia-800'],
  ];
  return (
    <span className="ml-auto hidden flex-wrap items-center gap-1.5 self-center lg:flex">
      <span className="text-xs text-muted-foreground">Key</span>
      {rows.map(([label, tone]) => (
        <span key={label} className={cn('rounded border px-1.5 py-0.5 text-xs font-medium', tone)}>
          {label}
        </span>
      ))}
    </span>
  );
}

type StatusFilter = 'ALL' | 'WAITING' | 'SCHEDULED' | 'PUBLISHED' | 'PROBLEM' | 'DRAFT';
const statusFilterLabels: Record<StatusFilter, string> = {
  ALL: 'Every status',
  WAITING: 'Waiting for approval',
  SCHEDULED: 'Scheduled',
  PUBLISHED: 'Published or sent',
  PROBLEM: 'Failed or sent back',
  DRAFT: 'Draft',
};
const statusGroups: Record<Exclude<StatusFilter, 'ALL'>, string[]> = {
  WAITING: ['PENDING_APPROVAL'],
  SCHEDULED: ['APPROVED', 'SCHEDULED', 'PUBLISH_REQUESTED', 'QUEUED', 'ACTIVE', 'RUNNING'],
  PUBLISHED: ['PUBLISHED', 'PARTLY_PUBLISHED', 'PUBLISHING', 'COMPLETED'],
  PROBLEM: ['FAILED', 'REJECTED'],
  DRAFT: ['DRAFT', 'PAUSED'],
};

function PlannerFilter({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: Array<[string, string]>;
}) {
  return (
    <label className="grid gap-1 text-xs font-medium text-label">
      {label}
      <Select value={value} onValueChange={(next) => onChange(String(next))}>
        <SelectTrigger className="h-8 w-44 bg-white text-xs [&>span]:truncate" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map(([key, text]) => (
            <SelectItem key={key} value={key}>
              {text}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </label>
  );
}
