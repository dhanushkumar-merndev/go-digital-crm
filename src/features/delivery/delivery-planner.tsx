'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, Plus } from 'lucide-react';
import { usePathname, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DatePickerInput } from '@/components/ui/date-picker-input';
import { istToday } from '@/components/ui/day-picker';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import type { PageSpec } from '@/lib/domain';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  bookDeliverySlot,
  caseStatusLabels,
  caseStatusVariant,
  fetchDeliveryPlanner,
  fetchDeliverySettings,
  saveDeliveryBay,
  saveDeliverySettings,
  type DeliveryPlanner as PlannerData,
  type DeliverySettingsPage,
  type PlannerSlot,
} from './delivery-api';
import { DeliveryCaseSheet } from './delivery-case-sheet';
import { useDeliveryAction } from './delivery-shared';

const IST = '+05:30';
type View = 'day' | 'week' | 'bays';

function addDays(date: string, days: number) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}
function dayLabel(date: string) {
  return new Date(`${date}T00:00:00${IST}`).toLocaleDateString('en-IN', {
    weekday: 'short',
    day: '2-digit',
    month: 'short',
  });
}
function istTime(value: string) {
  return new Date(value).toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Kolkata',
  });
}
function istDate(value: string) {
  return new Date(value).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}
function timesOfDay(start: string, end: string, minutes: number) {
  const toMinutes = (value: string) => {
    const [h, m] = value.split(':').map(Number);
    return h * 60 + m;
  };
  const out: string[] = [];
  for (let at = toMinutes(start); at + minutes <= toMinutes(end); at += minutes)
    out.push(`${String(Math.floor(at / 60)).padStart(2, '0')}:${String(at % 60).padStart(2, '0')}`);
  return out;
}

export function DeliveryPlanner({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const scope = workspaceQueryScope(session);
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const initialView = searchParams.get('view');
  const initialDate = searchParams.get('date');
  const [view, setView] = useState<View>(
    initialView === 'week' || initialView === 'bays' ? initialView : 'day',
  );
  const [date, setDate] = useState(() =>
    initialDate && /^\d{4}-\d{2}-\d{2}$/.test(initialDate) ? initialDate : istToday(),
  );
  const [branchId, setBranchId] = useState(() => searchParams.get('branch') ?? '');
  const [openCase, setOpenCase] = useState<string | null>(null);
  const [bookAt, setBookAt] = useState<{ bayId: string; bayName: string; time: string } | null>(
    null,
  );
  const days = view === 'week' ? 7 : 1;
  const planner = useQuery({
    queryKey: ['delivery-planner', ...scope, branchId, date, days],
    queryFn: ({ signal }) => fetchDeliveryPlanner({ branchId, fromDate: date, days }, signal),
    enabled: view !== 'bays',
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const syncUrl = (nextView: View, nextDate: string, nextBranch: string) => {
    const next = new URLSearchParams();
    if (nextView !== 'day') next.set('view', nextView);
    if (nextDate && nextDate !== istToday()) next.set('date', nextDate);
    if (nextBranch) next.set('branch', nextBranch);
    replaceQueryString(pathname, next.toString());
  };
  const changeView = (next: View) => {
    setView(next);
    syncUrl(next, date, branchId);
  };
  const changeDate = (nextDate: string) => {
    setDate(nextDate);
    syncUrl(view, nextDate, branchId);
  };
  const changeBranch = (nextBranch: string) => {
    setBranchId(nextBranch);
    syncUrl(view, date, nextBranch);
  };
  const branches = planner.data?.branches ?? [];
  const header = (
    <PageHeader
      spec={{ ...spec, primaryAction: undefined }}
      actions={
        view !== 'bays' ? (
          <div className="flex flex-wrap items-center gap-2">
            {branches.length > 1 ? (
              <Select
                value={branchId || planner.data?.branch_id || ''}
                onValueChange={(value) => changeBranch(String(value))}
              >
                <SelectTrigger className="h-9 w-48 bg-white [&>span]:truncate" aria-label="Branch">
                  <SelectValue placeholder="Branch" />
                </SelectTrigger>
                <SelectContent>
                  {branches.map((branch) => (
                    <SelectItem key={branch.id} value={branch.id}>
                      {branch.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : null}
            <Button
              variant="outline"
              size="icon"
              className="size-9 bg-white"
              aria-label="Earlier"
              onClick={() => changeDate(addDays(date, -days))}
            >
              <ChevronLeft className="size-4" />
            </Button>
            <DatePickerInput
              value={date}
              clearable={false}
              aria-label="Planner date"
              onChange={(value) => value && changeDate(value)}
            />
            <Button
              variant="outline"
              size="icon"
              className="size-9 bg-white"
              aria-label="Later"
              onClick={() => changeDate(addDays(date, days))}
            >
              <ChevronRight className="size-4" />
            </Button>
            <Button variant="ghost" size="sm" onClick={() => changeDate(istToday())}>
              Today
            </Button>
          </div>
        ) : null
      }
    />
  );

  return (
    <PageShell>
      {header}
      <UnderlineTabs
        ariaLabel="Planner views"
        value={view}
        onValueChange={(value) => changeView(value as View)}
        tabs={[
          { value: 'day', label: 'Day' },
          { value: 'week', label: 'Week' },
          { value: 'bays', label: 'Bays & settings' },
        ]}
        rightSlot={
          view !== 'bays' ? (
            <div className="hidden flex-wrap items-center gap-2 text-[11px] lg:flex">
              <span className="inline-flex items-center gap-1 rounded border border-teal-200 bg-teal-50 px-2 py-0.5 text-teal-900">
                Ready
              </span>
              <span className="inline-flex items-center gap-1 rounded border border-amber-200 bg-amber-50 px-2 py-0.5 text-amber-900">
                Not ready
              </span>
              <span className="inline-flex items-center gap-1 rounded border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-emerald-900">
                Delivered
              </span>
            </div>
          ) : undefined
        }
      />
      {view === 'bays' ? (
        <BaysAndSettings />
      ) : planner.isPending ? (
        <Skeleton className="h-[480px] rounded-xl" />
      ) : planner.isError || !planner.data ? (
        <ErrorState
          title="The planner could not be loaded"
          description="Try again. If it keeps failing, your Delivery permission or branch may have changed."
          reference="GDM-DELIVERY-PLANNER"
          onRetry={() => void planner.refetch()}
          retrying={planner.isFetching}
        />
      ) : (
        <div className="grid gap-4 xl:grid-cols-12">
          <div className={cn('min-w-0 xl:col-span-9', planner.isFetching && 'opacity-70')}>
            {planner.data.bays.length === 0 ? (
              <SectionCard title="No delivery bays">
                <EmptyState
                  bare
                  title="This branch has no active delivery bay"
                  description="The Delivery Manager adds bays under Bays & settings."
                />
              </SectionCard>
            ) : view === 'day' ? (
              <DayGrid
                data={planner.data}
                date={date}
                onOpen={setOpenCase}
                onBook={(bayId, bayName, time) => setBookAt({ bayId, bayName, time })}
              />
            ) : (
              <WeekGrid data={planner.data} from={date} onOpen={setOpenCase} />
            )}
          </div>
          <SectionCard
            title="Not slotted yet"
            description="Preparing or ready, no slot booked"
            className="min-w-0 xl:col-span-3"
            flush
          >
            {planner.data.unslotted.length === 0 ? (
              <EmptyState bare title="Every car has a slot" />
            ) : (
              <ul className="max-h-[560px] divide-y divide-slate-100 overflow-y-auto">
                {planner.data.unslotted.map((row) => (
                  <li key={row.case_id}>
                    <button
                      type="button"
                      onClick={() => setOpenCase(row.case_id)}
                      className="w-full px-4 py-2.5 text-left hover:bg-slate-50/80"
                    >
                      <span className="flex items-center justify-between gap-2">
                        <span className="truncate text-sm font-medium text-heading">
                          {row.customer_name}
                        </span>
                        <Badge
                          variant={caseStatusVariant[row.status]}
                          className="shrink-0 rounded px-1.5 py-0 text-[10px]"
                        >
                          {caseStatusLabels[row.status]}
                        </Badge>
                      </span>
                      <span className="block truncate text-[11px] text-muted-foreground">
                        {row.booking_number} · {row.vehicle ?? 'Car'}
                        {row.promised_date
                          ? ` · promised ${row.promised_date.slice(8)}/${row.promised_date.slice(5, 7)}`
                          : ''}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>
        </div>
      )}
      {bookAt && planner.data ? (
        <BookFromPlanner
          data={planner.data}
          date={date}
          at={bookAt}
          onClose={() => setBookAt(null)}
        />
      ) : null}
      <DeliveryCaseSheet caseId={openCase} onClose={() => setOpenCase(null)} />
    </PageShell>
  );
}

function SlotCard({ slot, onOpen }: { slot: PlannerSlot; onOpen: (id: string) => void }) {
  return (
    <button
      type="button"
      onClick={() => onOpen(slot.case_id)}
      className={cn(
        'w-full rounded-md border px-2 py-1.5 text-left text-xs',
        slot.status === 'USED'
          ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
          : slot.ready
            ? 'border-teal-200 bg-teal-50 text-teal-900'
            : 'border-amber-200 bg-amber-50 text-amber-900',
      )}
    >
      <span className="block truncate font-medium">{slot.customer_name}</span>
      <span className="block truncate text-[11px] opacity-80">
        {slot.booking_number} · {slot.vehicle ?? 'Car'}
      </span>
      <span className="block text-[11px] opacity-80">
        {slot.status === 'USED'
          ? 'Delivered'
          : slot.ready
            ? slot.customer_informed
              ? 'Ready · customer told'
              : 'Ready · customer not told'
            : 'Not ready yet'}
      </span>
    </button>
  );
}

function DayGrid({
  data,
  date,
  onOpen,
  onBook,
}: {
  data: PlannerData;
  date: string;
  onOpen: (caseId: string) => void;
  onBook: (bayId: string, bayName: string, time: string) => void;
}) {
  const settings = data.settings ?? {
    slot_minutes: 60,
    day_start: '09:30',
    day_end: '19:00',
    days_ahead: 45,
  };
  const times = timesOfDay(
    settings.day_start.slice(0, 5),
    settings.day_end.slice(0, 5),
    settings.slot_minutes,
  );
  const [now] = useState(() => Date.now());
  const slotAt = (bayId: string, time: string) => {
    const start = new Date(`${date}T${time}:00${IST}`).getTime();
    const end = start + settings.slot_minutes * 60_000;
    return data.slots.find(
      (slot) =>
        slot.bay_id === bayId &&
        new Date(slot.starts_at).getTime() < end &&
        new Date(slot.ends_at).getTime() > start,
    );
  };
  return (
    <SectionCard title={dayLabel(date)} description={`${settings.slot_minutes}-minute slots`} flush>
      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-16">Time</TableHead>
              {data.bays.map((bay) => (
                <TableHead key={bay.id}>{bay.name}</TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {times.map((time) => {
              const past = new Date(`${date}T${time}:00${IST}`).getTime() < now;
              return (
                <TableRow key={time}>
                  <TableCell className="align-top text-xs tabular-nums text-muted-foreground">
                    {time}
                  </TableCell>
                  {data.bays.map((bay) => {
                    const slot = slotAt(bay.id, time);
                    const startsHere = slot && istTime(slot.starts_at) === time;
                    return (
                      <TableCell key={bay.id} className="min-w-44 py-1.5 align-top">
                        {slot ? (
                          startsHere ? (
                            <SlotCard slot={slot} onOpen={onOpen} />
                          ) : (
                            <span className="block h-full text-[11px] text-muted-foreground">
                              ↳ {slot.customer_name}
                            </span>
                          )
                        ) : past || !data.can_manage ? null : (
                          <button
                            type="button"
                            onClick={() => onBook(bay.id, bay.name, time)}
                            className="flex w-full items-center justify-center rounded-md border border-dashed border-slate-200 py-2 text-[11px] text-slate-400 hover:border-primary hover:text-primary"
                            aria-label={`Book ${bay.name} at ${time}`}
                          >
                            <Plus className="size-3" />
                          </button>
                        )}
                      </TableCell>
                    );
                  })}
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
    </SectionCard>
  );
}

function WeekGrid({
  data,
  from,
  onOpen,
}: {
  data: PlannerData;
  from: string;
  onOpen: (caseId: string) => void;
}) {
  const days = Array.from({ length: 7 }, (_, index) => addDays(from, index));
  const bayName = new Map(data.bays.map((bay) => [bay.id, bay.name]));
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-7">
      {days.map((day) => {
        const slots = data.slots.filter((slot) => istDate(slot.starts_at) === day);
        return (
          <div key={day} className="rounded-xl border border-slate-200 bg-white p-2.5">
            <p className="mb-2 flex items-center justify-between text-xs font-medium text-heading">
              {dayLabel(day)}
              <span className="text-[11px] font-normal text-muted-foreground">{slots.length}</span>
            </p>
            {slots.length === 0 ? (
              <p className="py-4 text-center text-[11px] text-muted-foreground">No slots</p>
            ) : (
              <div className="space-y-1.5">
                {slots.map((slot) => (
                  <div key={slot.id}>
                    <p className="mb-0.5 text-[11px] tabular-nums text-muted-foreground">
                      {istTime(slot.starts_at)} · {bayName.get(slot.bay_id) ?? 'Bay'}
                    </p>
                    <SlotCard slot={slot} onOpen={onOpen} />
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function BookFromPlanner({
  data,
  date,
  at,
  onClose,
}: {
  data: PlannerData;
  date: string;
  at: { bayId: string; bayName: string; time: string };
  onClose: () => void;
}) {
  const [caseId, setCaseId] = useState('');
  const chosen = data.unslotted.find((row) => row.case_id === caseId);
  const book = useDeliveryAction(bookDeliverySlot, 'Slot booked', onClose);
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title={`Book ${at.bayName}, ${dayLabel(date)} ${at.time}`}
      description="Pick a car that is preparing or ready. Then tell the customer and record it on the delivery."
      size="md"
      submitLabel="Book slot"
      pending={book.isPending}
      submitDisabled={!chosen}
      onSubmit={(event) => {
        event.preventDefault();
        if (!chosen) return;
        book.mutate({
          caseId: chosen.case_id,
          version: chosen.version,
          bayId: at.bayId,
          startsAt: new Date(`${date}T${at.time}:00${IST}`).toISOString(),
        });
      }}
    >
      <FormDialogSection title="Which car" columns={1}>
        <FormDialogField label="Delivery" required>
          <Select value={caseId} onValueChange={(value) => setCaseId(String(value))}>
            <SelectTrigger className="w-full [&>span]:truncate" aria-label="Delivery">
              <SelectValue
                placeholder={
                  data.unslotted.length ? 'Pick a delivery' : 'No car waiting for a slot'
                }
              />
            </SelectTrigger>
            <SelectContent>
              {data.unslotted.map((row) => (
                <SelectItem key={row.case_id} value={row.case_id}>
                  {row.customer_name} · {row.booking_number} · {caseStatusLabels[row.status]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

// ------------------------------------------------------------------ bays and settings
function BaysAndSettings() {
  const session = useWorkspaceSession();
  const query = useQuery({
    queryKey: ['delivery-settings', ...workspaceQueryScope(session)],
    queryFn: ({ signal }) => fetchDeliverySettings(signal),
    retry: retryRpcRead,
  });
  const [editing, setEditing] = useState<{
    branchId: string;
    bay: DeliverySettingsPage['branches'][number]['bays'][number] | null;
  } | null>(null);
  if (query.isPending) return <Skeleton className="h-[360px] rounded-xl" />;
  if (query.isError || !query.data)
    return (
      <ErrorState
        title="Settings could not be loaded"
        description="Try again."
        reference="GDM-DELIVERY-SETTINGS"
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );
  const data = query.data;
  return (
    <div className="space-y-4">
      <SettingsCard key={data.settings.version} data={data} />
      {data.branches.map((branch) => (
        <SectionCard
          key={branch.id}
          title={`${branch.name} · delivery bays`}
          description="Where cars are handed over. Each bay takes one car per slot."
          action={
            data.is_lead ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => setEditing({ branchId: branch.id, bay: null })}
              >
                <Plus className="size-3.5" />
                Add bay
              </Button>
            ) : null
          }
          flush
        >
          {branch.bays.length === 0 ? (
            <EmptyState bare title="No bays yet" />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Bay</TableHead>
                    <TableHead>Order</TableHead>
                    <TableHead>Upcoming slots</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="w-20" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {branch.bays.map((bay) => (
                    <TableRow key={bay.id} className="hover:bg-slate-50/80">
                      <TableCell className="font-medium text-heading">{bay.name}</TableCell>
                      <TableCell className="tabular-nums">{bay.sort_order}</TableCell>
                      <TableCell className="tabular-nums">{bay.upcoming}</TableCell>
                      <TableCell>
                        <Badge
                          variant={bay.active ? 'success' : 'secondary'}
                          className="rounded px-2 py-0 text-[11px]"
                        >
                          {bay.active ? 'In use' : 'Not in use'}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        {data.is_lead ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => setEditing({ branchId: branch.id, bay })}
                          >
                            Edit
                          </Button>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </SectionCard>
      ))}
      {editing ? (
        <BayDialog
          branchId={editing.branchId}
          bay={editing.bay}
          nextOrder={
            (data.branches.find((branch) => branch.id === editing.branchId)?.bays.length ?? 0) + 1
          }
          onClose={() => setEditing(null)}
        />
      ) : null}
    </div>
  );
}

function SettingsCard({ data }: { data: DeliverySettingsPage }) {
  const [values, setValues] = useState({
    slot_minutes: String(data.settings.slot_minutes),
    day_start: data.settings.day_start.slice(0, 5),
    day_end: data.settings.day_end.slice(0, 5),
    days_ahead: String(data.settings.days_ahead),
  });
  const save = useDeliveryAction(saveDeliverySettings, 'Settings saved');
  const editable = data.is_lead;
  return (
    <SectionCard
      title="Delivery hours and slots"
      description="Applies to every branch. Changing it does not move slots already booked."
      action={
        editable ? (
          <Button
            size="sm"
            disabled={save.isPending}
            onClick={() =>
              save.mutate({
                version: data.settings.version,
                settings: {
                  slot_minutes: Number(values.slot_minutes),
                  day_start: values.day_start,
                  day_end: values.day_end,
                  days_ahead: Number(values.days_ahead),
                },
              })
            }
          >
            Save
          </Button>
        ) : null
      }
    >
      <div className="grid gap-3 sm:grid-cols-4">
        <label className="grid gap-1.5 text-xs font-medium text-label">
          Slot length
          <Select
            value={values.slot_minutes}
            disabled={!editable}
            onValueChange={(value) => setValues((current) => ({ ...current, slot_minutes: value }))}
          >
            <SelectTrigger
              className="h-9 w-full bg-white [&>span]:truncate"
              aria-label="Slot length"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {['30', '45', '60', '90', '120'].map((value) => (
                <SelectItem key={value} value={value}>
                  {value} minutes
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        <label className="grid gap-1.5 text-xs font-medium text-label">
          First slot from
          <Input
            type="time"
            value={values.day_start}
            disabled={!editable}
            onChange={(event) =>
              setValues((current) => ({ ...current, day_start: event.target.value }))
            }
          />
        </label>
        <label className="grid gap-1.5 text-xs font-medium text-label">
          Last slot ends by
          <Input
            type="time"
            value={values.day_end}
            disabled={!editable}
            onChange={(event) =>
              setValues((current) => ({ ...current, day_end: event.target.value }))
            }
          />
        </label>
        <label className="grid gap-1.5 text-xs font-medium text-label">
          Book up to (days ahead)
          <Input
            inputMode="numeric"
            value={values.days_ahead}
            disabled={!editable}
            onChange={(event) =>
              setValues((current) => ({
                ...current,
                days_ahead: event.target.value.replace(/\D/g, '').slice(0, 3),
              }))
            }
          />
        </label>
      </div>
      {!editable ? (
        <p className="mt-2 text-xs text-muted-foreground">
          Only the Delivery Manager changes these.
        </p>
      ) : null}
    </SectionCard>
  );
}

function BayDialog({
  branchId,
  bay,
  nextOrder,
  onClose,
}: {
  branchId: string;
  bay: DeliverySettingsPage['branches'][number]['bays'][number] | null;
  nextOrder: number;
  onClose: () => void;
}) {
  const [name, setName] = useState(bay?.name ?? '');
  const [active, setActive] = useState(bay?.active ?? true);
  const [order, setOrder] = useState(String(bay?.sort_order ?? nextOrder));
  const save = useDeliveryAction(saveDeliveryBay, bay ? 'Bay saved' : 'Bay added', onClose);
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title={bay ? `Edit ${bay.name}` : 'Add a delivery bay'}
      description="A bay that is not in use keeps its history but takes no new slots."
      size="md"
      submitLabel={bay ? 'Save bay' : 'Add bay'}
      pending={save.isPending}
      submitDisabled={name.trim().length < 2}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          bayId: bay?.id ?? null,
          version: bay?.version ?? null,
          bay: {
            branch_id: branchId,
            name: name.trim(),
            active,
            sort_order: Number(order) || 1,
          },
        });
      }}
    >
      <FormDialogSection title="Bay" columns={2}>
        <FormDialogField label="Name" required>
          <Input
            value={name}
            maxLength={60}
            placeholder="e.g. Celebration bay"
            onChange={(event) => setName(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Order" required>
          <Input
            inputMode="numeric"
            value={order}
            onChange={(event) => setOrder(event.target.value.replace(/\D/g, '').slice(0, 3))}
          />
        </FormDialogField>
        <FormDialogField label="In use">
          <Switch checked={active} onCheckedChange={setActive} aria-label="In use" />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}
