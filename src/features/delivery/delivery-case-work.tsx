'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import {
  CalendarClock,
  Camera,
  CheckCircle2,
  FileSignature,
  Loader2,
  MessageSquareText,
  Paperclip,
  Ticket,
  Trash2,
} from 'lucide-react';
import { useRef, useState } from 'react';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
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
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  downloadOperationalCaseDocument,
  uploadOperationalCaseDocument,
} from '@/features/operations/operational-case-api';
import {
  bookDeliverySlot,
  cancelDeliverySlot,
  completeDeliveryHandover,
  deliveryErrorText,
  fetchDeliveryPlanner,
  fuelLevelLabels,
  fuelLevels,
  handoverDocumentLabels,
  handoverDocuments,
  informChannelLabels,
  informChannels,
  markDeliveryCustomerInformed,
  pdiCategoryLabels,
  pdiStatusLabels,
  pdiStatuses,
  requiredHandoverDocuments,
  saveDeliveryPdi,
  setDeliveryChecklist,
  type DeliveryCaseDetail,
  type DeliveryChecklistItem,
  type FuelLevel,
  type InformChannel,
  type PdiPointStatus,
} from './delivery-api';
import {
  InfoItem,
  SectionCard,
  dateOnly,
  dateTime,
  slotLabel,
  useDeliveryAction,
  useInvalidateDelivery,
} from './delivery-shared';

const IST = '+05:30';

export async function openDeliveryFile(objectFileId: string) {
  try {
    const file = await downloadOperationalCaseDocument(objectFileId);
    window.open(file.download_url, '_blank', 'noopener,noreferrer');
  } catch {
    toast.add({
      type: 'error',
      title: 'File could not be opened',
      description: 'Try again. If it keeps failing, the file may have been removed.',
    });
  }
}

// ------------------------------------------------------------------ PDI
export function DeliveryPdiTab({
  detail,
  editable,
}: {
  detail: DeliveryCaseDetail;
  editable: boolean;
}) {
  const pdi = detail.pdi;
  const passed = pdi?.status === 'PASSED';
  const [items, setItems] = useState(() =>
    Object.fromEntries(
      (pdi?.items ?? []).map((item) => [
        item.id,
        { status: item.status, defect_notes: item.defect_notes ?? '' },
      ]),
    ),
  );
  const [technician, setTechnician] = useState(pdi?.technician_name ?? '');
  const [notes, setNotes] = useState(pdi?.notes ?? '');
  const save = useDeliveryAction(saveDeliveryPdi, (input) =>
    input.action === 'START'
      ? 'PDI started'
      : input.action === 'PASS'
        ? 'PDI passed'
        : input.action === 'REOPEN'
          ? 'PDI reopened'
          : 'PDI saved',
  );

  if (detail.status === 'WAITING')
    return (
      <SectionCard title="Pre-delivery inspection">
        <p className="text-sm text-muted-foreground">
          The PDI starts once Inventory allocates a car to this booking.
        </p>
      </SectionCard>
    );
  if (!pdi)
    return (
      <SectionCard title="Pre-delivery inspection">
        <p className="text-sm text-muted-foreground">
          The standard PDI checks the exterior, interior, mechanical, electrical and tyres before
          the car is shown to the customer. Defects must be fixed before the car can be marked
          ready.
        </p>
        {editable ? (
          <Button
            className="mt-3"
            size="sm"
            disabled={save.isPending}
            onClick={() =>
              save.mutate({ caseId: detail.id, version: detail.version, action: 'START' })
            }
          >
            Start PDI
          </Button>
        ) : null}
      </SectionCard>
    );

  const canEdit = editable && !passed;
  const payload = () =>
    pdi.items.map((item) => ({
      id: item.id,
      status: items[item.id]?.status ?? item.status,
      defect_notes: items[item.id]?.defect_notes.trim() || null,
    }));
  const values = Object.values(items);
  const pending = values.filter((value) => value.status === 'PENDING').length;
  const failed = values.filter((value) => value.status === 'FAILED').length;
  const fixed = values.filter((value) => value.status === 'RECTIFIED').length;
  const categories = [...new Set(pdi.items.map((item) => item.category))];

  return (
    <div className="space-y-4">
      <SectionCard
        title="Pre-delivery inspection"
        action={
          passed ? (
            <span className="flex items-center gap-2">
              <Badge variant="success" className="rounded px-2 py-0 text-[11px]">
                Passed
              </Badge>
              {detail.permissions.is_lead && editable ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={save.isPending}
                  onClick={() =>
                    save.mutate({ caseId: detail.id, version: detail.version, action: 'REOPEN' })
                  }
                >
                  Reopen PDI
                </Button>
              ) : null}
            </span>
          ) : (
            <Badge
              variant={failed > 0 ? 'rose' : 'warning'}
              className="rounded px-2 py-0 text-[11px]"
            >
              {failed > 0 ? `${failed} defect${failed > 1 ? 's' : ''} open` : `${pending} to check`}
            </Badge>
          )
        }
      >
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <InfoItem label="Points">{pdi.items.length}</InfoItem>
          <InfoItem label="Not checked">{pending}</InfoItem>
          <InfoItem label="Defects open">{failed}</InfoItem>
          <InfoItem label="Defects fixed">{fixed}</InfoItem>
        </div>
        {passed ? (
          <p className="mt-2 text-xs text-muted-foreground">
            Checked by {pdi.technician_name ?? '—'} · passed {dateTime(pdi.completed_at)}
            {pdi.completed_by_name ? ` · recorded by ${pdi.completed_by_name}` : ''}
          </p>
        ) : null}
      </SectionCard>

      {categories.map((category) => (
        <SectionCard key={category} title={pdiCategoryLabels[category] ?? category}>
          <ul className="divide-y divide-slate-100">
            {pdi.items
              .filter((item) => item.category === category)
              .map((item) => {
                const value = items[item.id] ?? { status: item.status, defect_notes: '' };
                const needsNote = value.status === 'FAILED' || value.status === 'RECTIFIED';
                return (
                  <li key={item.id} className="grid gap-2 py-2 sm:grid-cols-[1fr_170px]">
                    <div className="min-w-0">
                      <p className="text-sm text-heading">{item.item_name}</p>
                      {needsNote ? (
                        canEdit ? (
                          <Input
                            className="mt-1 h-8 text-xs"
                            value={value.defect_notes}
                            maxLength={1000}
                            placeholder={
                              value.status === 'FAILED'
                                ? 'What is wrong (e.g. scratch on rear bumper)'
                                : 'What was wrong and how it was fixed'
                            }
                            onChange={(event) =>
                              setItems((current) => ({
                                ...current,
                                [item.id]: { ...value, defect_notes: event.target.value },
                              }))
                            }
                          />
                        ) : (
                          <p className="text-xs text-rose-700">{item.defect_notes}</p>
                        )
                      ) : null}
                    </div>
                    {canEdit ? (
                      <Select
                        value={value.status}
                        onValueChange={(status) =>
                          setItems((current) => ({
                            ...current,
                            [item.id]: { ...value, status: status as PdiPointStatus },
                          }))
                        }
                      >
                        <SelectTrigger
                          className="h-8 w-full bg-white text-xs [&>span]:truncate"
                          aria-label={item.item_name}
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {pdiStatuses.map((status) => (
                            <SelectItem key={status} value={status}>
                              {pdiStatusLabels[status]}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    ) : (
                      <span
                        className={cn(
                          'self-center text-xs font-medium',
                          item.status === 'FAILED'
                            ? 'text-rose-700'
                            : item.status === 'PENDING'
                              ? 'text-amber-700'
                              : 'text-emerald-700',
                        )}
                      >
                        {pdiStatusLabels[item.status]}
                      </span>
                    )}
                  </li>
                );
              })}
          </ul>
        </SectionCard>
      ))}

      {canEdit ? (
        <SectionCard title="Sign-off">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="grid gap-1.5 text-xs font-medium text-label">
              Technician who checked the car
              <Input
                value={technician}
                maxLength={120}
                placeholder="e.g. Suresh (workshop)"
                onChange={(event) => setTechnician(event.target.value)}
              />
            </label>
            <label className="grid gap-1.5 text-xs font-medium text-label sm:col-span-2">
              Notes
              <Textarea
                value={notes}
                maxLength={2000}
                onChange={(event) => setNotes(event.target.value)}
              />
            </label>
          </div>
          <div className="mt-3 flex flex-wrap justify-end gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={save.isPending}
              onClick={() =>
                save.mutate({
                  caseId: detail.id,
                  version: detail.version,
                  action: 'SAVE',
                  items: payload(),
                  technician,
                  notes,
                })
              }
            >
              Save
            </Button>
            <Button
              size="sm"
              disabled={save.isPending || pending > 0 || failed > 0 || technician.trim().length < 2}
              title={
                pending > 0
                  ? 'Check every point first'
                  : failed > 0
                    ? 'Fix the defects first'
                    : undefined
              }
              onClick={() =>
                save.mutate({
                  caseId: detail.id,
                  version: detail.version,
                  action: 'PASS',
                  items: payload(),
                  technician,
                  notes,
                })
              }
            >
              <CheckCircle2 className="size-3.5" />
              Pass PDI
            </Button>
          </div>
        </SectionCard>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------ preparation and documents
export function DeliveryPrepTab({
  detail,
  editable,
}: {
  detail: DeliveryCaseDetail;
  editable: boolean;
}) {
  const update = useDeliveryAction(setDeliveryChecklist, 'Checklist updated');
  const set = (items: { id: string; state: 'DONE' | 'NOT_NEEDED' | 'OPEN' }[]) =>
    update.mutate({ caseId: detail.id, version: detail.version, items });
  const section = (category: 'PREPARATION' | 'DOCUMENTS', title: string) => {
    const items = detail.checklist.filter((item) => item.category === category);
    const open = items.filter((item) => !item.completed && !item.not_applicable && !item.optional);
    return (
      <SectionCard
        title={title}
        action={
          editable && open.length > 0 ? (
            <Button
              size="sm"
              variant="outline"
              disabled={update.isPending}
              onClick={() => set(open.map((item) => ({ id: item.id, state: 'DONE' })))}
            >
              Tick all required
            </Button>
          ) : null
        }
      >
        <ul className="divide-y divide-slate-100">
          {items.map((item) => (
            <ChecklistRow
              key={item.id}
              item={item}
              editable={editable}
              busy={update.isPending}
              onChange={(state) => set([{ id: item.id, state }])}
            />
          ))}
        </ul>
      </SectionCard>
    );
  };
  return (
    <div className="space-y-4">
      {detail.accessories.length > 0 ? (
        <SectionCard title="Accessories (fitted by the Accessories team)">
          <ul className="divide-y divide-slate-100">
            {detail.accessories.map((accessory) => (
              <li key={accessory.id} className="flex items-center justify-between gap-3 py-2">
                <span className="text-sm text-heading">
                  {accessory.name}
                  {accessory.quantity > 1 ? ` × ${accessory.quantity}` : ''}
                </span>
                <Badge
                  variant={accessory.status === 'FITTED' ? 'success' : 'warning'}
                  className="rounded px-2 py-0 text-[11px]"
                >
                  {accessory.status === 'FITTED'
                    ? `Fitted ${dateOnly(accessory.fitted_at)}`
                    : accessory.status.replaceAll('_', ' ').toLowerCase()}
                </Badge>
              </li>
            ))}
          </ul>
        </SectionCard>
      ) : null}
      {section('PREPARATION', 'Preparing the car')}
      {section('DOCUMENTS', 'Documents for the customer')}
    </div>
  );
}

function ChecklistRow({
  item,
  editable,
  busy,
  onChange,
}: {
  item: DeliveryChecklistItem;
  editable: boolean;
  busy: boolean;
  onChange: (state: 'DONE' | 'NOT_NEEDED' | 'OPEN') => void;
}) {
  return (
    <li className="flex items-center gap-3 py-2">
      <Checkbox
        aria-label={item.label}
        checked={item.completed}
        disabled={!editable || busy || item.not_applicable}
        onCheckedChange={(checked) => onChange(checked ? 'DONE' : 'OPEN')}
      />
      <div className="min-w-0 flex-1">
        <p
          className={cn(
            'text-sm',
            item.not_applicable ? 'text-muted-foreground line-through' : 'text-heading',
          )}
        >
          {item.label}
          {item.optional ? (
            <span className="ml-1.5 text-[11px] text-muted-foreground">if it applies</span>
          ) : null}
        </p>
        {item.completed && item.completed_at ? (
          <p className="text-[11px] text-muted-foreground">
            {item.completed_by_name ?? 'Done'} · {dateTime(item.completed_at)}
          </p>
        ) : null}
      </div>
      {editable && item.optional && !item.completed ? (
        <Button
          size="sm"
          variant="ghost"
          className="h-7 text-xs"
          disabled={busy}
          onClick={() => onChange(item.not_applicable ? 'OPEN' : 'NOT_NEEDED')}
        >
          {item.not_applicable ? 'Needed after all' : 'Not needed'}
        </Button>
      ) : null}
    </li>
  );
}

// ------------------------------------------------------------------ slot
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

export function DeliverySlotTab({
  detail,
  editable,
}: {
  detail: DeliveryCaseDetail;
  editable: boolean;
}) {
  const [picking, setPicking] = useState(false);
  const [dialog, setDialog] = useState<'cancel' | 'inform' | null>(null);
  const slot = detail.slot;
  return (
    <div className="space-y-4">
      <SectionCard
        title="Delivery slot"
        action={
          editable ? (
            <Button
              size="sm"
              variant={slot ? 'outline' : 'default'}
              onClick={() => setPicking(true)}
            >
              <CalendarClock className="size-3.5" />
              {slot ? 'Move slot' : 'Book a slot'}
            </Button>
          ) : null
        }
      >
        {slot ? (
          <>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              <InfoItem label="When">{slotLabel(slot.starts_at)}</InfoItem>
              <InfoItem label="Bay">{slot.bay_name}</InfoItem>
              <InfoItem label="Customer told">
                {slot.customer_informed_at ? (
                  `${dateTime(slot.customer_informed_at)} · ${informChannelLabels[slot.informed_channel as InformChannel] ?? slot.informed_channel ?? ''}`
                ) : (
                  <span className="text-amber-700">Not yet</span>
                )}
              </InfoItem>
            </div>
            {slot.note ? <p className="mt-2 text-sm text-heading">{slot.note}</p> : null}
            {detail.status !== 'READY' ? (
              <p className="mt-2 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-900">
                The slot is tentative until the car is marked ready.
              </p>
            ) : null}
            {editable ? (
              <div className="mt-3 flex flex-wrap justify-end gap-2">
                <Button size="sm" variant="ghost" onClick={() => setDialog('cancel')}>
                  Cancel slot
                </Button>
                <Button size="sm" variant="outline" onClick={() => setDialog('inform')}>
                  <MessageSquareText className="size-3.5" />
                  {slot.customer_informed_at ? 'Told the customer again' : 'Customer told'}
                </Button>
              </div>
            ) : null}
          </>
        ) : (
          <p className="text-sm text-muted-foreground">
            {detail.status === 'DELIVERED'
              ? 'The car has been delivered.'
              : 'No slot booked. Agree a time with the customer, then book a free bay.'}
          </p>
        )}
      </SectionCard>
      {picking ? <SlotPicker detail={detail} onClose={() => setPicking(false)} /> : null}
      {detail.slot_history.length > 0 ? (
        <SectionCard title="Earlier slots">
          <ul className="divide-y divide-slate-100">
            {detail.slot_history.map((entry) => (
              <li key={entry.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                <span className="text-heading">
                  {slotLabel(entry.starts_at)} · {entry.bay_name}
                </span>
                <span className="text-xs text-muted-foreground">
                  {entry.status === 'USED'
                    ? 'Delivered'
                    : entry.status === 'MOVED'
                      ? 'Moved'
                      : 'Cancelled'}
                  {entry.close_reason ? ` · ${entry.close_reason}` : ''}
                </span>
              </li>
            ))}
          </ul>
        </SectionCard>
      ) : null}
      {dialog === 'cancel' ? (
        <CancelSlotDialog detail={detail} onClose={() => setDialog(null)} />
      ) : null}
      {dialog === 'inform' ? (
        <InformDialog detail={detail} onClose={() => setDialog(null)} />
      ) : null}
    </div>
  );
}

function SlotPicker({ detail, onClose }: { detail: DeliveryCaseDetail; onClose: () => void }) {
  const today = istToday();
  const [date, setDate] = useState(
    detail.promised_date && detail.promised_date > today ? detail.promised_date : today,
  );
  const [choice, setChoice] = useState<{ bayId: string; time: string } | null>(null);
  const [note, setNote] = useState('');
  const planner = useQuery({
    queryKey: ['delivery-planner', detail.branch_id, date, 1],
    queryFn: ({ signal }) =>
      fetchDeliveryPlanner({ branchId: detail.branch_id, fromDate: date, days: 1 }, signal),
    retry: retryRpcRead,
  });
  const book = useDeliveryAction(bookDeliverySlot, 'Slot booked', onClose);
  const settings = planner.data?.settings ?? detail.settings;
  const times = timesOfDay(
    settings.day_start.slice(0, 5),
    settings.day_end.slice(0, 5),
    settings.slot_minutes,
  );
  const [now] = useState(() => Date.now());
  const taken = (bayId: string, time: string) => {
    const start = new Date(`${date}T${time}:00${IST}`).getTime();
    const end = start + settings.slot_minutes * 60_000;
    return (planner.data?.slots ?? []).find(
      (slot) =>
        slot.bay_id === bayId &&
        slot.case_id !== detail.id &&
        new Date(slot.starts_at).getTime() < end &&
        new Date(slot.ends_at).getTime() > start,
    );
  };
  const maxDate = new Date(Date.parse(`${today}T00:00:00${IST}`) + settings.days_ahead * 86_400_000)
    .toISOString()
    .slice(0, 10);

  return (
    <SectionCard
      title="Pick a free slot"
      action={
        <Button size="sm" variant="ghost" onClick={onClose}>
          Close
        </Button>
      }
    >
      <div className="flex flex-wrap items-end gap-3">
        <label className="grid gap-1.5 text-xs font-medium text-label">
          Date
          <DatePickerInput
            value={date}
            min={today}
            max={maxDate}
            clearable={false}
            aria-label="Slot date"
            onChange={(value) => {
              setDate(value);
              setChoice(null);
            }}
          />
        </label>
        <p className="pb-2 text-xs text-muted-foreground">
          {settings.slot_minutes}-minute slots, {settings.day_start.slice(0, 5)}–
          {settings.day_end.slice(0, 5)}
        </p>
      </div>
      {planner.isPending ? (
        <Skeleton className="mt-3 h-32 rounded-lg" />
      ) : (planner.data?.bays ?? []).length === 0 ? (
        <p className="mt-3 text-sm text-muted-foreground">
          This branch has no active delivery bay. The Delivery Manager adds bays on the Planner.
        </p>
      ) : (
        <div className="mt-3 space-y-3">
          {(planner.data?.bays ?? []).map((bay) => (
            <div key={bay.id}>
              <p className="mb-1.5 text-xs font-medium text-heading">{bay.name}</p>
              <div className="flex flex-wrap gap-1.5">
                {times.map((time) => {
                  const other = taken(bay.id, time);
                  const past = new Date(`${date}T${time}:00${IST}`).getTime() < now;
                  const chosen = choice?.bayId === bay.id && choice.time === time;
                  return (
                    <button
                      key={time}
                      type="button"
                      disabled={Boolean(other) || past}
                      title={other ? `${other.customer_name} · ${other.booking_number}` : undefined}
                      onClick={() => setChoice({ bayId: bay.id, time })}
                      className={cn(
                        'rounded-md border px-2 py-1 text-xs tabular-nums',
                        chosen
                          ? 'border-primary bg-primary text-primary-foreground'
                          : other
                            ? 'cursor-not-allowed border-slate-200 bg-slate-100 text-slate-400 line-through'
                            : past
                              ? 'cursor-not-allowed border-slate-100 text-slate-300'
                              : 'border-slate-200 bg-white text-heading hover:border-primary',
                      )}
                    >
                      {time}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
          <label className="grid gap-1.5 text-xs font-medium text-label">
            Note for the team (optional)
            <Input
              value={note}
              maxLength={500}
              placeholder="e.g. Family of five coming; keep the cake ready"
              onChange={(event) => setNote(event.target.value)}
            />
          </label>
          <div className="flex justify-end">
            <Button
              size="sm"
              disabled={!choice || book.isPending}
              onClick={() =>
                choice &&
                book.mutate({
                  caseId: detail.id,
                  version: detail.version,
                  bayId: choice.bayId,
                  startsAt: new Date(`${date}T${choice.time}:00${IST}`).toISOString(),
                  note: note.trim() || null,
                })
              }
            >
              {book.isPending ? <Loader2 className="size-3.5 animate-spin" /> : null}
              {detail.slot ? 'Move to this slot' : 'Book this slot'}
            </Button>
          </div>
        </div>
      )}
    </SectionCard>
  );
}

function CancelSlotDialog({
  detail,
  onClose,
}: {
  detail: DeliveryCaseDetail;
  onClose: () => void;
}) {
  const [reason, setReason] = useState('');
  const cancel = useDeliveryAction(cancelDeliverySlot, 'Slot cancelled', onClose);
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title="Cancel the delivery slot"
      description="The bay is freed for another car. Tell the customer yourself if they already know the time."
      size="md"
      destructive
      submitLabel="Cancel slot"
      pending={cancel.isPending}
      submitDisabled={reason.trim().length < 5}
      onSubmit={(event) => {
        event.preventDefault();
        cancel.mutate({ caseId: detail.id, version: detail.version, reason: reason.trim() });
      }}
    >
      <FormDialogSection title="Why" columns={1}>
        <FormDialogField label="Reason" required>
          <Textarea
            value={reason}
            maxLength={500}
            placeholder="e.g. Customer travelling; will call to fix a new date"
            onChange={(event) => setReason(event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

function InformDialog({ detail, onClose }: { detail: DeliveryCaseDetail; onClose: () => void }) {
  const [channel, setChannel] = useState<InformChannel>('CALL');
  const [note, setNote] = useState('');
  const inform = useDeliveryAction(markDeliveryCustomerInformed, 'Recorded', onClose);
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title="Customer told the delivery slot"
      description={`Records that you told ${detail.customer.name} about ${slotLabel(detail.slot?.starts_at)}. The CRM does not send anything itself.`}
      size="md"
      submitLabel="Record"
      pending={inform.isPending}
      onSubmit={(event) => {
        event.preventDefault();
        inform.mutate({
          caseId: detail.id,
          version: detail.version,
          channel,
          note: note.trim() || null,
        });
      }}
    >
      <FormDialogSection title="How" columns={1}>
        <FormDialogField label="Told by" required>
          <Select value={channel} onValueChange={(value) => setChannel(value as InformChannel)}>
            <SelectTrigger className="w-full [&>span]:truncate" aria-label="Told by">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {informChannels.map((value) => (
                <SelectItem key={value} value={value}>
                  {informChannelLabels[value]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Note" optional>
          <Textarea
            value={note}
            maxLength={500}
            placeholder="e.g. Will come with his father; asked for a demo of the app"
            onChange={(event) => setNote(event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

// ------------------------------------------------------------------ handover
type UploadedFile = { id: string; name: string };

function useDeliveryUpload(detail: DeliveryCaseDetail) {
  return useMutation({
    meta: { toast: false },
    mutationFn: async (file: File): Promise<UploadedFile> => {
      if (file.size > 15 * 1024 * 1024) throw new Error('DELIVERY_FILE_TOO_LARGE');
      const id = await uploadOperationalCaseDocument({
        organizationId: detail.organization_id,
        record: { id: detail.id, branch_id: detail.branch_id, resource_type: 'delivery_case' },
        file,
      });
      return { id, name: file.name };
    },
    onError: (error) =>
      toast.add({ type: 'error', title: 'Upload failed', description: deliveryErrorText(error) }),
  });
}

function nowLocalTime() {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(11, 16);
}

export function DeliveryHandoverTab({
  detail,
  editable,
}: {
  detail: DeliveryCaseDetail;
  editable: boolean;
}) {
  if (detail.status === 'DELIVERED') return <HandoverRecord detail={detail} />;
  if (detail.status !== 'READY')
    return (
      <SectionCard title="Handover">
        <p className="text-sm text-muted-foreground">
          The handover form opens once the car is marked ready (every line on the Overview green).
        </p>
      </SectionCard>
    );
  if (!editable)
    return (
      <SectionCard title="Handover">
        <p className="text-sm text-muted-foreground">
          {detail.assigned_user_name
            ? `${detail.assigned_user_name} hands this car over.`
            : 'Take the delivery to hand the car over.'}
        </p>
      </SectionCard>
    );
  return <HandoverForm detail={detail} />;
}

function HandoverForm({ detail }: { detail: DeliveryCaseDetail }) {
  const invalidate = useInvalidateDelivery();
  const readyDocs = detail.checklist
    .filter((item) => item.category === 'DOCUMENTS' && item.completed && item.code)
    .map((item) => item.code as string);
  const [deliveredDate, setDeliveredDate] = useState(istToday);
  const [deliveredTime, setDeliveredTime] = useState(nowLocalTime);
  const [odometer, setOdometer] = useState('');
  const [fuel, setFuel] = useState<FuelLevel | ''>('');
  const [keys, setKeys] = useState('2');
  const [walkaround, setWalkaround] = useState(false);
  const [appSetup, setAppSetup] = useState(false);
  const [service, setService] = useState('');
  const [receivedBy, setReceivedBy] = useState(detail.customer.name);
  const [documents, setDocuments] = useState<string[]>(
    handoverDocuments.filter((code) => readyDocs.includes(code)),
  );
  const [photos, setPhotos] = useState<UploadedFile[]>([]);
  const [signature, setSignature] = useState<UploadedFile | null>(null);
  const [note, setNote] = useState('');
  const photoInput = useRef<HTMLInputElement>(null);
  const signatureInput = useRef<HTMLInputElement>(null);
  const upload = useDeliveryUpload(detail);
  const complete = useMutation({
    meta: { toast: false },
    mutationFn: completeDeliveryHandover,
    onSuccess: (result) => {
      toast.add({
        type: 'success',
        title: 'Car delivered',
        description: result.gate_pass_number
          ? `Gate pass ${result.gate_pass_number}. Sales and Customer Care have been told.`
          : 'Sales and Customer Care have been told.',
      });
      invalidate();
    },
    onError: (error) => {
      toast.add({ type: 'error', title: 'Not delivered', description: deliveryErrorText(error) });
      invalidate();
    },
  });

  const odometerValue = Number(odometer);
  const missing = [
    !odometer || !Number.isInteger(odometerValue) || odometerValue < 0 || odometerValue > 5000
      ? 'odometer (0–5000 km)'
      : null,
    !fuel ? 'fuel level' : null,
    !walkaround ? 'walk-around' : null,
    requiredHandoverDocuments.some((code) => !documents.includes(code))
      ? 'invoice, policy and RC/TR'
      : null,
    photos.length === 0 ? 'a photo' : null,
    !signature ? 'signed acknowledgement' : null,
  ].filter(Boolean) as string[];

  const pick = async (files: FileList | null, kind: 'photo' | 'signature') => {
    if (!files) return;
    for (const file of Array.from(files)) {
      const uploaded = await upload.mutateAsync(file).catch(() => null);
      if (!uploaded) continue;
      if (kind === 'photo') setPhotos((current) => [...current, uploaded].slice(0, 12));
      else setSignature(uploaded);
    }
  };

  return (
    <div className="space-y-4">
      <SectionCard title="The car">
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="grid gap-1.5 text-xs font-medium text-label">
            Delivered date
            <DatePickerInput
              value={deliveredDate}
              max={istToday()}
              clearable={false}
              aria-label="Delivered date"
              onChange={setDeliveredDate}
            />
          </label>
          <label className="grid gap-1.5 text-xs font-medium text-label">
            Delivered time
            <Input
              type="time"
              value={deliveredTime}
              aria-label="Delivered time"
              onChange={(event) => setDeliveredTime(event.target.value)}
            />
          </label>
          <label className="grid gap-1.5 text-xs font-medium text-label">
            Odometer (km)
            <Input
              inputMode="numeric"
              value={odometer}
              placeholder="e.g. 12"
              onChange={(event) => setOdometer(event.target.value.replace(/\D/g, '').slice(0, 4))}
            />
          </label>
          <label className="grid gap-1.5 text-xs font-medium text-label">
            Fuel
            <Select value={fuel} onValueChange={(value) => setFuel(value as FuelLevel)}>
              <SelectTrigger className="w-full bg-white [&>span]:truncate" aria-label="Fuel">
                <SelectValue placeholder="Pick" />
              </SelectTrigger>
              <SelectContent>
                {fuelLevels.map((level) => (
                  <SelectItem key={level} value={level}>
                    {fuelLevelLabels[level]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
          <label className="grid gap-1.5 text-xs font-medium text-label">
            Keys handed
            <Select value={keys} onValueChange={setKeys}>
              <SelectTrigger className="w-full bg-white [&>span]:truncate" aria-label="Keys handed">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {['1', '2', '3', '4'].map((value) => (
                  <SelectItem key={value} value={value}>
                    {value}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
          <label className="grid gap-1.5 text-xs font-medium text-label">
            First service due
            <DatePickerInput
              value={service}
              min={istToday()}
              aria-label="First service due"
              onChange={setService}
            />
          </label>
          <label className="grid gap-1.5 text-xs font-medium text-label">
            Received by
            <Input
              value={receivedBy}
              maxLength={160}
              onChange={(event) => setReceivedBy(event.target.value)}
            />
          </label>
        </div>
        <div className="mt-3 flex flex-wrap gap-5">
          <label className="flex items-center gap-2 text-sm text-heading">
            <Checkbox
              checked={walkaround}
              onCheckedChange={(value) => setWalkaround(value === true)}
            />
            Feature walk-around done with the customer
          </label>
          <label className="flex items-center gap-2 text-sm text-heading">
            <Checkbox checked={appSetup} onCheckedChange={(value) => setAppSetup(value === true)} />
            Connected-car app set up
          </label>
        </div>
      </SectionCard>

      <SectionCard title="Documents handed to the customer">
        <div className="grid gap-2 sm:grid-cols-2">
          {handoverDocuments.map((code) => (
            <label key={code} className="flex items-center gap-2 text-sm text-heading">
              <Checkbox
                checked={documents.includes(code)}
                onCheckedChange={(checked) =>
                  setDocuments((current) =>
                    checked ? [...current, code] : current.filter((value) => value !== code),
                  )
                }
              />
              {handoverDocumentLabels[code]}
              {(requiredHandoverDocuments as readonly string[]).includes(code) ? (
                <span className="text-[11px] text-rose-600">required</span>
              ) : null}
            </label>
          ))}
        </div>
      </SectionCard>

      <SectionCard title="Photos and signature">
        <input
          ref={photoInput}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(event) => {
            void pick(event.target.files, 'photo');
            event.target.value = '';
          }}
        />
        <input
          ref={signatureInput}
          type="file"
          accept="image/*,application/pdf"
          hidden
          onChange={(event) => {
            void pick(event.target.files, 'signature');
            event.target.value = '';
          }}
        />
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={upload.isPending || photos.length >= 12}
            onClick={() => photoInput.current?.click()}
          >
            <Camera className="size-3.5" />
            Add delivery photo
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={upload.isPending}
            onClick={() => signatureInput.current?.click()}
          >
            <FileSignature className="size-3.5" />
            {signature ? 'Replace signed acknowledgement' : 'Upload signed acknowledgement'}
          </Button>
          {upload.isPending ? (
            <span className="flex items-center gap-1 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" />
              Uploading…
            </span>
          ) : null}
        </div>
        <ul className="mt-3 space-y-1.5">
          {photos.map((file) => (
            <li key={file.id} className="flex items-center justify-between gap-2 text-sm">
              <button
                type="button"
                className="flex items-center gap-1.5 truncate text-primary hover:underline"
                onClick={() => void openDeliveryFile(file.id)}
              >
                <Camera className="size-3.5" />
                {file.name}
              </button>
              <Button
                size="icon"
                variant="ghost"
                className="size-7"
                aria-label={`Remove ${file.name}`}
                onClick={() =>
                  setPhotos((current) => current.filter((value) => value.id !== file.id))
                }
              >
                <Trash2 className="size-3.5" />
              </Button>
            </li>
          ))}
          {signature ? (
            <li className="flex items-center gap-1.5 text-sm">
              <button
                type="button"
                className="flex items-center gap-1.5 truncate text-primary hover:underline"
                onClick={() => void openDeliveryFile(signature.id)}
              >
                <Paperclip className="size-3.5" />
                {signature.name}
              </button>
              <span className="text-[11px] text-muted-foreground">signed acknowledgement</span>
            </li>
          ) : null}
        </ul>
      </SectionCard>

      <SectionCard title="Hand over">
        <label className="grid gap-1.5 text-xs font-medium text-label">
          Note (optional)
          <Textarea
            value={note}
            maxLength={2000}
            onChange={(event) => setNote(event.target.value)}
          />
        </label>
        {missing.length > 0 ? (
          <p className="mt-2 text-xs text-amber-800">Still needed: {missing.join(', ')}.</p>
        ) : null}
        <div className="mt-3 flex justify-end">
          <Button
            disabled={missing.length > 0 || complete.isPending || upload.isPending || !signature}
            onClick={() =>
              signature &&
              complete.mutate({
                caseId: detail.id,
                version: detail.version,
                handover: {
                  delivered_at: deliveredDate
                    ? new Date(`${deliveredDate}T${deliveredTime || '12:00'}`).toISOString()
                    : null,
                  odometer_km: odometerValue,
                  fuel_level: fuel as FuelLevel,
                  keys_handed: Number(keys),
                  walkaround_done: walkaround,
                  app_setup_done: appSetup,
                  first_service_due: service || null,
                  received_by_name: receivedBy.trim() || null,
                  handed_documents: documents,
                  photo_file_ids: photos.map((file) => file.id),
                  signature_file_id: signature.id,
                  note: note.trim() || null,
                },
              })
            }
          >
            {complete.isPending ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <Ticket className="size-4" />
            )}
            Deliver and issue gate pass
          </Button>
        </div>
      </SectionCard>
    </div>
  );
}

function HandoverRecord({ detail }: { detail: DeliveryCaseDetail }) {
  const handover = detail.handover;
  return (
    <div className="space-y-4">
      <SectionCard title="Delivered">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <InfoItem label="Gate pass">{handover.gate_pass_number ?? '—'}</InfoItem>
          <InfoItem label="Delivered at">{dateTime(handover.delivered_at)}</InfoItem>
          <InfoItem label="Delivered by">{handover.delivered_by_name ?? '—'}</InfoItem>
          <InfoItem label="Received by">
            {handover.received_by_name ?? detail.customer.name}
          </InfoItem>
          <InfoItem label="Odometer">
            {handover.odometer_km != null ? `${handover.odometer_km} km` : '—'}
          </InfoItem>
          <InfoItem label="Fuel">
            {handover.fuel_level
              ? (fuelLevelLabels[handover.fuel_level as FuelLevel] ?? handover.fuel_level)
              : '—'}
          </InfoItem>
          <InfoItem label="Keys">{handover.keys_handed ?? '—'}</InfoItem>
          <InfoItem label="First service due">{dateOnly(handover.first_service_due)}</InfoItem>
          <InfoItem label="Walk-around / app">
            {handover.walkaround_done ? 'Walk-around done' : '—'}
            {handover.app_setup_done ? ' · app set up' : ''}
          </InfoItem>
        </div>
      </SectionCard>
      <SectionCard title="Documents handed">
        <ul className="grid gap-1 sm:grid-cols-2">
          {(handover.handed_documents ?? []).map((code) => (
            <li key={code} className="flex items-center gap-1.5 text-sm text-heading">
              <CheckCircle2 className="size-3.5 text-emerald-600" />
              {handoverDocumentLabels[code as keyof typeof handoverDocumentLabels] ?? code}
            </li>
          ))}
        </ul>
      </SectionCard>
      <SectionCard title="Photos and signature">
        <ul className="space-y-1.5">
          {handover.photos.map((file) => (
            <li key={file.id}>
              <button
                type="button"
                className="flex items-center gap-1.5 text-sm text-primary hover:underline"
                onClick={() => void openDeliveryFile(file.id)}
              >
                <Camera className="size-3.5" />
                {file.name ?? 'Delivery photo'}
              </button>
            </li>
          ))}
          {handover.signature_file_id ? (
            <li>
              <button
                type="button"
                className="flex items-center gap-1.5 text-sm text-primary hover:underline"
                onClick={() => void openDeliveryFile(handover.signature_file_id!)}
              >
                <FileSignature className="size-3.5" />
                {handover.signature_file_name ?? 'Signed acknowledgement'}
              </button>
            </li>
          ) : null}
        </ul>
      </SectionCard>
      <SectionCard title="Customer feedback">
        <p className="text-sm text-heading">
          {detail.feedback
            ? detail.feedback.rating != null
              ? `${detail.feedback.rating} of 5`
              : `Asked · ${detail.feedback.status.replaceAll('_', ' ').toLowerCase()}`
            : 'Not asked yet. Ask from the Feedback page.'}
        </p>
      </SectionCard>
    </div>
  );
}
