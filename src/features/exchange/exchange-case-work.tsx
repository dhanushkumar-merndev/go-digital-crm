'use client';

import { useMutation } from '@tanstack/react-query';
import {
  CalendarClock,
  CheckCircle2,
  CircleDashed,
  FileText,
  Loader2,
  Paperclip,
  ThumbsDown,
  ThumbsUp,
  Upload,
} from 'lucide-react';
import { useRef, useState } from 'react';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { DatePickerInput } from '@/components/ui/date-picker-input';
import { istToday } from '@/components/ui/day-picker';
import { Input } from '@/components/ui/input';
import { Progress } from '@/components/ui/progress';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { cn } from '@/lib/utils';
import {
  downloadOperationalCaseDocument,
  uploadOperationalCaseDocument,
} from '@/features/operations/operational-case-api';
import {
  answerExchangeOffer,
  completeExchangePickup,
  conditionGradeLabels,
  conditionGrades,
  decideExchangeApproval,
  exchangeErrorText,
  informChannelLabels,
  informChannels,
  inspectionCategoryLabels,
  inspectionPlaceLabels,
  inspectionPlaces,
  insuranceTypeLabels,
  insuranceTypes,
  makeExchangeOffer,
  offerApprovalLabels,
  pointGradeLabels,
  pointGrades,
  proposeExchangePrice,
  recordExchangeRcTransfer,
  rupees,
  saveExchangeInspection,
  scheduleExchangeInspection,
  setExchangePapers,
  transmissions,
  type ConditionGrade,
  type ExchangeCaseDetail,
  type ExchangePaper,
  type InformChannel,
  type InspectionPlace,
  type InsuranceType,
  type PaperState,
  type PointGrade,
} from './exchange-api';
import {
  InfoItem,
  SectionCard,
  dateOnly,
  dateTime,
  formatRegistration,
  gapPercent,
  inputValue,
  numberOrNull,
  todayIso,
  useExchangeAction,
  whenLabel,
} from './exchange-shared';

export async function openExchangeFile(objectFileId: string) {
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

type UploadedFile = { id: string; name: string };

export function useExchangeUpload(
  detail: Pick<ExchangeCaseDetail, 'id' | 'branch_id' | 'organization_id'>,
) {
  return useMutation({
    meta: { toast: false },
    mutationFn: async (file: File): Promise<UploadedFile> => {
      if (file.size > 15 * 1024 * 1024) throw new Error('EXCHANGE_FILE_TOO_LARGE');
      const id = await uploadOperationalCaseDocument({
        organizationId: detail.organization_id,
        record: { id: detail.id, branch_id: detail.branch_id, resource_type: 'exchange_case' },
        file,
      });
      return { id, name: file.name };
    },
    onError: (error) =>
      toast.add({ type: 'error', title: 'Upload failed', description: exchangeErrorText(error) }),
  });
}

function FilePickButton({
  label,
  busy,
  accept = 'application/pdf,image/*',
  onFile,
  size = 'sm',
}: {
  label: string;
  busy: boolean;
  accept?: string;
  onFile: (file: File) => void;
  size?: 'sm' | 'default';
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        accept={accept}
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) onFile(file);
        }}
      />
      <Button
        type="button"
        size={size}
        variant="outline"
        disabled={busy}
        onClick={() => input.current?.click()}
      >
        {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Upload className="size-3.5" />}
        {label}
      </Button>
    </>
  );
}

const IST = '+05:30';
function localDateTime(value: string | null) {
  if (!value) return { date: todayIso(), time: '11:00' };
  const date = new Date(value);
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString();
  return { date: local.slice(0, 10), time: local.slice(11, 16) };
}
function addDays(iso: string, days: number) {
  const date = new Date(`${iso}T00:00:00`);
  date.setDate(date.getDate() + days);
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 10);
}
const yesNo = (value: boolean | null | undefined) =>
  value === null || value === undefined ? '—' : value ? 'Yes' : 'No';

// ------------------------------------------------------------------ inspection
export function ExchangeInspectionTab({
  detail,
  editable,
}: {
  detail: ExchangeCaseDetail;
  editable: boolean;
}) {
  const [schedule, setSchedule] = useState(false);
  const inspection = detail.inspection;
  const canEdit =
    editable &&
    (detail.status === 'REQUESTED' || detail.status === 'INSPECTION_SCHEDULED') &&
    !(inspection.inspected_at && detail.price.proposed_value);
  return (
    <div className="space-y-4">
      <SectionCard
        title="When and where"
        action={
          editable &&
          (detail.status === 'REQUESTED' || detail.status === 'INSPECTION_SCHEDULED') &&
          !inspection.inspected_at ? (
            <Button size="sm" variant="outline" onClick={() => setSchedule(true)}>
              <CalendarClock className="size-3.5" />
              {inspection.at ? 'Move inspection' : 'Book inspection'}
            </Button>
          ) : null
        }
      >
        {inspection.at ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <InfoItem label="Inspection">{whenLabel(inspection.at)}</InfoItem>
            <InfoItem label="Place">
              {inspection.place
                ? (inspectionPlaceLabels[inspection.place as InspectionPlace] ?? inspection.place)
                : '—'}
            </InfoItem>
            <InfoItem label="Address">{inspection.address ?? 'Showroom'}</InfoItem>
            {inspection.inspected_at ? (
              <>
                <InfoItem label="Inspected">{dateTime(inspection.inspected_at)}</InfoItem>
                <InfoItem label="By">{inspection.inspected_by_name ?? '—'}</InfoItem>
                <InfoItem label="Overall condition">
                  {inspection.condition_grade
                    ? conditionGradeLabels[inspection.condition_grade]
                    : '—'}
                </InfoItem>
              </>
            ) : null}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            Not booked yet. Call the customer and agree a time at the showroom or their place.
          </p>
        )}
      </SectionCard>
      {canEdit ? <InspectionForm detail={detail} /> : <InspectionRecord detail={detail} />}
      {schedule ? <ScheduleDialog detail={detail} onClose={() => setSchedule(false)} /> : null}
    </div>
  );
}

function ScheduleDialog({ detail, onClose }: { detail: ExchangeCaseDetail; onClose: () => void }) {
  const initial = localDateTime(detail.inspection.at);
  const [date, setDate] = useState(initial.date);
  const [time, setTime] = useState(initial.time);
  const [place, setPlace] = useState<InspectionPlace>(
    (detail.inspection.place as InspectionPlace | null) ?? 'SHOWROOM',
  );
  const [address, setAddress] = useState(detail.inspection.address ?? '');
  const [note, setNote] = useState('');
  const save = useExchangeAction(scheduleExchangeInspection, 'Inspection booked', onClose);
  const needsAddress = place !== 'SHOWROOM';
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title={detail.inspection.at ? 'Move the inspection' : 'Book the inspection'}
      description="The Sales Consultant and the customer's history are told."
      size="md"
      submitLabel="Save"
      pending={save.isPending}
      submitDisabled={!date || !time || (needsAddress && address.trim().length < 5)}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          caseId: detail.id,
          version: detail.version,
          at: new Date(`${date}T${time}:00${IST}`).toISOString(),
          place,
          address: needsAddress ? address.trim() : null,
          note: note.trim() || null,
        });
      }}
    >
      <FormDialogSection title="When" columns={2}>
        <FormDialogField label="Date" required>
          <DatePickerInput
            value={date}
            min={istToday()}
            clearable={false}
            aria-label="Inspection date"
            onChange={setDate}
          />
        </FormDialogField>
        <FormDialogField label="Time" required>
          <Input type="time" value={time} onChange={(event) => setTime(event.target.value)} />
        </FormDialogField>
      </FormDialogSection>
      <FormDialogSection title="Where" columns={1}>
        <FormDialogField label="Place" required>
          <Select value={place} onValueChange={(value) => setPlace(value as InspectionPlace)}>
            <SelectTrigger className="w-full [&>span]:truncate" aria-label="Place">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {inspectionPlaces.map((value) => (
                <SelectItem key={value} value={value}>
                  {inspectionPlaceLabels[value]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        {needsAddress ? (
          <FormDialogField label="Address" required>
            <Textarea
              value={address}
              maxLength={300}
              onChange={(event) => setAddress(event.target.value)}
              placeholder="House, street, area, landmark"
            />
          </FormDialogField>
        ) : null}
        <FormDialogField label="Note" optional>
          <Input
            value={note}
            maxLength={500}
            onChange={(event) => setNote(event.target.value)}
            placeholder="e.g. Bring the RC and both keys"
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

type PointDraft = { grade: PointGrade | null; note: string };

function InspectionForm({ detail }: { detail: ExchangeCaseDetail }) {
  const v = detail.vehicle;
  const c = detail.checks;
  const [points, setPoints] = useState<Record<string, PointDraft>>(() =>
    Object.fromEntries(
      detail.inspection.items.map((item) => [
        item.code,
        { grade: item.grade, note: item.note ?? '' },
      ]),
    ),
  );
  const [vehicle, setVehicle] = useState({
    registration: v?.registration ?? '',
    variant: v?.variant ?? '',
    model_year: inputValue(v?.model_year),
    fuel_type: v?.fuel_type ?? '',
    transmission: v?.transmission?.toUpperCase() ?? '',
    colour: v?.colour ?? '',
    odometer_km: inputValue(v?.odometer_km),
    owners_count: inputValue(v?.owners_count),
  });
  const [checks, setChecks] = useState({
    rc_verified: c.rc_verified,
    insurance_type: c.insurance_type,
    insurance_valid_until: c.insurance_valid_until ?? '',
    insurance_claims: c.insurance_claims,
    hypothecated: c.hypothecated,
    loan_bank: c.loan_bank ?? '',
    loan_outstanding: inputValue(c.loan_outstanding),
    challan_amount: inputValue(c.challan_amount),
  });
  const [condition, setCondition] = useState<ConditionGrade | null>(
    detail.inspection.condition_grade,
  );
  const [note, setNote] = useState(detail.inspection.note ?? '');
  const [photos, setPhotos] = useState<UploadedFile[]>(() =>
    detail.inspection.photos.map((photo) => ({ id: photo.id, name: photo.name ?? 'Photo' })),
  );
  const upload = useExchangeUpload(detail);
  const save = useExchangeAction(saveExchangeInspection, (input) =>
    input.inspection.complete ? 'Inspection done' : 'Inspection saved',
  );
  const graded = Object.values(points).filter((point) => point.grade).length;
  const total = detail.inspection.items.length;
  const categories = Array.from(new Set(detail.inspection.items.map((item) => item.category)));

  const payload = (complete: boolean) => ({
    caseId: detail.id,
    version: detail.version,
    inspection: {
      complete,
      items: Object.entries(points).map(([code, point]) => ({
        code,
        grade: point.grade,
        note: point.note.trim() || null,
      })),
      condition_grade: condition,
      note: note.trim() || null,
      photo_file_ids: photos.map((photo) => photo.id),
      vehicle: {
        registration: vehicle.registration.trim() || undefined,
        variant: vehicle.variant.trim() || undefined,
        model_year: numberOrNull(vehicle.model_year),
        fuel_type: vehicle.fuel_type.trim() || undefined,
        transmission: vehicle.transmission || undefined,
        colour: vehicle.colour.trim() || undefined,
        odometer_km: numberOrNull(vehicle.odometer_km),
        owners_count: numberOrNull(vehicle.owners_count),
      },
      checks: {
        rc_verified: checks.rc_verified,
        insurance_type: checks.insurance_type,
        insurance_valid_until: checks.insurance_valid_until || null,
        insurance_claims: checks.insurance_claims,
        hypothecated: checks.hypothecated,
        loan_bank: checks.hypothecated ? checks.loan_bank.trim() || null : null,
        loan_outstanding: checks.hypothecated ? numberOrNull(checks.loan_outstanding) : null,
        challan_amount: numberOrNull(checks.challan_amount),
      },
    },
  });
  const ready =
    graded === total &&
    condition !== null &&
    checks.rc_verified !== null &&
    checks.insurance_type !== null &&
    checks.hypothecated !== null &&
    numberOrNull(vehicle.odometer_km) !== null &&
    (!checks.hypothecated ||
      (checks.loan_bank.trim().length > 1 && numberOrNull(checks.loan_outstanding) !== null));

  const yesNoSelect = (
    value: boolean | null,
    onChange: (next: boolean | null) => void,
    label: string,
  ) => (
    <Select
      value={value === null ? '' : value ? 'yes' : 'no'}
      onValueChange={(next) => onChange(next === 'yes')}
    >
      <SelectTrigger className="w-full [&>span]:truncate" aria-label={label}>
        <SelectValue placeholder="Pick" />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="yes">Yes</SelectItem>
        <SelectItem value="no">No</SelectItem>
      </SelectContent>
    </Select>
  );

  return (
    <>
      <SectionCard title="The car as it is">
        <div className="grid gap-3 sm:grid-cols-4">
          <FormDialogField label="Registration">
            <Input
              value={vehicle.registration}
              maxLength={24}
              onChange={(event) => setVehicle({ ...vehicle, registration: event.target.value })}
            />
          </FormDialogField>
          <FormDialogField label="Variant">
            <Input
              value={vehicle.variant}
              maxLength={120}
              onChange={(event) => setVehicle({ ...vehicle, variant: event.target.value })}
            />
          </FormDialogField>
          <FormDialogField label="Year">
            <Input
              inputMode="numeric"
              value={vehicle.model_year}
              onChange={(event) => setVehicle({ ...vehicle, model_year: event.target.value })}
            />
          </FormDialogField>
          <FormDialogField label="Kilometres" required>
            <Input
              inputMode="numeric"
              value={vehicle.odometer_km}
              onChange={(event) => setVehicle({ ...vehicle, odometer_km: event.target.value })}
            />
          </FormDialogField>
          <FormDialogField label="Fuel">
            <Input
              value={vehicle.fuel_type}
              maxLength={40}
              onChange={(event) => setVehicle({ ...vehicle, fuel_type: event.target.value })}
            />
          </FormDialogField>
          <FormDialogField label="Transmission">
            <Select
              value={vehicle.transmission}
              onValueChange={(value) => setVehicle({ ...vehicle, transmission: value })}
            >
              <SelectTrigger className="w-full [&>span]:truncate" aria-label="Transmission">
                <SelectValue placeholder="Pick" />
              </SelectTrigger>
              <SelectContent>
                {transmissions.map((value) => (
                  <SelectItem key={value} value={value}>
                    {value === 'MANUAL' || value === 'AUTOMATIC'
                      ? value[0] + value.slice(1).toLowerCase()
                      : value}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FormDialogField>
          <FormDialogField label="Colour">
            <Input
              value={vehicle.colour}
              maxLength={60}
              onChange={(event) => setVehicle({ ...vehicle, colour: event.target.value })}
            />
          </FormDialogField>
          <FormDialogField label="Owners">
            <Input
              inputMode="numeric"
              value={vehicle.owners_count}
              onChange={(event) => setVehicle({ ...vehicle, owners_count: event.target.value })}
            />
          </FormDialogField>
        </div>
      </SectionCard>

      <SectionCard title="Background checks">
        <div className="grid gap-3 sm:grid-cols-4">
          <FormDialogField label="RC matches the car" required>
            {yesNoSelect(
              checks.rc_verified,
              (next) => setChecks({ ...checks, rc_verified: next }),
              'RC matches',
            )}
          </FormDialogField>
          <FormDialogField label="Insurance" required>
            <Select
              value={checks.insurance_type ?? ''}
              onValueChange={(value) =>
                setChecks({ ...checks, insurance_type: value as InsuranceType })
              }
            >
              <SelectTrigger className="w-full [&>span]:truncate" aria-label="Insurance">
                <SelectValue placeholder="Pick" />
              </SelectTrigger>
              <SelectContent>
                {insuranceTypes.map((value) => (
                  <SelectItem key={value} value={value}>
                    {insuranceTypeLabels[value]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FormDialogField>
          <FormDialogField label="Insurance valid till">
            <DatePickerInput
              value={checks.insurance_valid_until}
              aria-label="Insurance valid till"
              onChange={(value) => setChecks({ ...checks, insurance_valid_until: value })}
            />
          </FormDialogField>
          <FormDialogField label="Claims made">
            {yesNoSelect(
              checks.insurance_claims,
              (next) => setChecks({ ...checks, insurance_claims: next }),
              'Claims made',
            )}
          </FormDialogField>
          <FormDialogField label="On loan (hypothecated)" required>
            {yesNoSelect(
              checks.hypothecated,
              (next) => setChecks({ ...checks, hypothecated: next }),
              'On loan',
            )}
          </FormDialogField>
          {checks.hypothecated ? (
            <>
              <FormDialogField label="Bank" required>
                <Input
                  value={checks.loan_bank}
                  maxLength={120}
                  onChange={(event) => setChecks({ ...checks, loan_bank: event.target.value })}
                />
              </FormDialogField>
              <FormDialogField label="Loan outstanding (₹)" required>
                <Input
                  inputMode="numeric"
                  value={checks.loan_outstanding}
                  onChange={(event) =>
                    setChecks({ ...checks, loan_outstanding: event.target.value })
                  }
                />
              </FormDialogField>
            </>
          ) : null}
          <FormDialogField label="Pending challans (₹)">
            <Input
              inputMode="numeric"
              value={checks.challan_amount}
              onChange={(event) => setChecks({ ...checks, challan_amount: event.target.value })}
            />
          </FormDialogField>
        </div>
      </SectionCard>

      <SectionCard
        title={`Inspection points · ${graded} of ${total} graded`}
        action={
          <Button
            size="sm"
            variant="ghost"
            onClick={() =>
              setPoints((current) =>
                Object.fromEntries(
                  Object.entries(current).map(([code, point]) => [
                    code,
                    point.grade ? point : { ...point, grade: 'GOOD' as PointGrade },
                  ]),
                ),
              )
            }
          >
            Mark the rest Good
          </Button>
        }
      >
        <div className="mb-4 space-y-2 rounded-lg border border-slate-100 bg-slate-50/70 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-medium text-heading">
              {total > 0 ? Math.round((graded / total) * 100) : 0}% graded
            </span>
            <div className="flex flex-wrap items-center gap-2 text-[11px] tabular-nums">
              <span className="text-emerald-700">
                Good {Object.values(points).filter((point) => point.grade === 'GOOD').length}
              </span>
              <span className="text-amber-700">
                Average {Object.values(points).filter((point) => point.grade === 'AVERAGE').length}
              </span>
              <span className="text-rose-700">
                Poor {Object.values(points).filter((point) => point.grade === 'POOR').length}
              </span>
              <span className="text-muted-foreground">
                N.A. {Object.values(points).filter((point) => point.grade === 'NA').length}
              </span>
            </div>
          </div>
          <Progress
            className="h-2 bg-white"
            value={total > 0 ? Math.round((graded / total) * 100) : 0}
          />
        </div>
        <div className="space-y-4">
          {categories.map((category) => (
            <div key={category}>
              <p className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {inspectionCategoryLabels[category] ?? category}
              </p>
              <ul className="divide-y divide-slate-100 rounded-lg border border-slate-100">
                {detail.inspection.items
                  .filter((item) => item.category === category)
                  .map((item) => {
                    const point = points[item.code] ?? { grade: null, note: '' };
                    return (
                      <li key={item.id} className="grid gap-2 px-3 py-2 sm:grid-cols-[1fr_auto]">
                        <div className="min-w-0">
                          <p className="text-sm text-heading">{item.label}</p>
                          {point.grade === 'AVERAGE' || point.grade === 'POOR' ? (
                            <Input
                              className="mt-1 h-8 text-xs"
                              placeholder="What is wrong (helps the price)"
                              maxLength={500}
                              value={point.note}
                              onChange={(event) =>
                                setPoints({
                                  ...points,
                                  [item.code]: { ...point, note: event.target.value },
                                })
                              }
                            />
                          ) : null}
                        </div>
                        <div className="flex gap-1" role="radiogroup" aria-label={item.label}>
                          {pointGrades.map((grade) => (
                            <button
                              key={grade}
                              type="button"
                              role="radio"
                              aria-checked={point.grade === grade}
                              onClick={() =>
                                setPoints({ ...points, [item.code]: { ...point, grade } })
                              }
                              className={cn(
                                'rounded-md border px-2 py-1 text-[11px] font-medium',
                                point.grade === grade
                                  ? grade === 'GOOD'
                                    ? 'border-emerald-300 bg-emerald-50 text-emerald-700'
                                    : grade === 'AVERAGE'
                                      ? 'border-amber-300 bg-amber-50 text-amber-800'
                                      : grade === 'POOR'
                                        ? 'border-rose-300 bg-rose-50 text-rose-700'
                                        : 'border-slate-300 bg-slate-100 text-slate-700'
                                  : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50',
                              )}
                            >
                              {pointGradeLabels[grade]}
                            </button>
                          ))}
                        </div>
                      </li>
                    );
                  })}
              </ul>
            </div>
          ))}
        </div>
      </SectionCard>

      <SectionCard
        title="Overall and photos"
        action={
          <FilePickButton
            label="Add photo"
            accept="image/*"
            busy={upload.isPending}
            onFile={(file) =>
              upload.mutate(file, {
                onSuccess: (uploaded) => setPhotos((current) => [...current, uploaded]),
              })
            }
          />
        }
      >
        <div className="grid gap-3 sm:grid-cols-[200px_1fr]">
          <FormDialogField label="Overall condition" required>
            <Select
              value={condition ?? ''}
              onValueChange={(value) => setCondition(value as ConditionGrade)}
            >
              <SelectTrigger className="w-full [&>span]:truncate" aria-label="Overall condition">
                <SelectValue placeholder="Pick" />
              </SelectTrigger>
              <SelectContent>
                {conditionGrades.map((value) => (
                  <SelectItem key={value} value={value}>
                    {conditionGradeLabels[value]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FormDialogField>
          <FormDialogField label="Inspection note" optional>
            <Textarea
              value={note}
              maxLength={2000}
              onChange={(event) => setNote(event.target.value)}
              placeholder="e.g. Rear bumper repainted, tyres need replacing in 5,000 km"
            />
          </FormDialogField>
        </div>
        {photos.length > 0 ? (
          <ul className="mt-3 flex flex-wrap gap-2">
            {photos.map((photo) => (
              <li
                key={photo.id}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-xs"
              >
                <button
                  type="button"
                  className="max-w-40 truncate text-primary hover:underline"
                  onClick={() => void openExchangeFile(photo.id)}
                >
                  {photo.name}
                </button>
                <button
                  type="button"
                  aria-label={`Remove ${photo.name}`}
                  className="text-slate-400 hover:text-rose-600"
                  onClick={() =>
                    setPhotos((current) => current.filter((item) => item.id !== photo.id))
                  }
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-3 text-xs text-muted-foreground">
            Add photos of all four sides, the dashboard with the odometer, and any damage.
          </p>
        )}
      </SectionCard>

      <div className="flex flex-wrap justify-end gap-2">
        <Button
          variant="outline"
          disabled={save.isPending}
          onClick={() => save.mutate(payload(false))}
        >
          Save draft
        </Button>
        <Button disabled={save.isPending || !ready} onClick={() => save.mutate(payload(true))}>
          <CheckCircle2 className="size-4" />
          Inspection done
        </Button>
      </div>
      {!ready ? (
        <p className="text-right text-[11px] text-muted-foreground">
          To finish: grade every point, the overall condition, kilometres, RC, insurance and loan.
        </p>
      ) : null}
    </>
  );
}

function InspectionRecord({ detail }: { detail: ExchangeCaseDetail }) {
  const v = detail.vehicle;
  const c = detail.checks;
  const items = detail.inspection.items;
  const flagged = items.filter((item) => item.grade === 'AVERAGE' || item.grade === 'POOR');
  if (!detail.inspection.inspected_at)
    return (
      <SectionCard title="Inspection">
        <p className="text-sm text-muted-foreground">
          {detail.assigned_user_name
            ? `${detail.assigned_user_name} inspects this car.`
            : 'Not inspected yet. Take the case to inspect it.'}
        </p>
      </SectionCard>
    );
  return (
    <>
      <SectionCard title="The car">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <InfoItem label="Car">{v?.label ?? '—'}</InfoItem>
          <InfoItem label="Registration">
            {v?.registration ? formatRegistration(v.registration) : '—'}
          </InfoItem>
          <InfoItem label="Kilometres">
            {v?.odometer_km !== null && v?.odometer_km !== undefined
              ? `${v.odometer_km.toLocaleString('en-IN')} km`
              : '—'}
          </InfoItem>
          <InfoItem label="Owners">{v?.owners_count ?? v?.ownership ?? '—'}</InfoItem>
          <InfoItem label="Fuel">{v?.fuel_type ?? '—'}</InfoItem>
          <InfoItem label="Transmission">{v?.transmission ?? '—'}</InfoItem>
          <InfoItem label="Colour">{v?.colour ?? '—'}</InfoItem>
        </div>
      </SectionCard>
      <SectionCard title="Background checks">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <InfoItem label="RC matches">{yesNo(c.rc_verified)}</InfoItem>
          <InfoItem label="Insurance">
            {c.insurance_type ? insuranceTypeLabels[c.insurance_type] : '—'}
            {c.insurance_valid_until ? ` till ${dateOnly(c.insurance_valid_until)}` : ''}
          </InfoItem>
          <InfoItem label="Claims made">{yesNo(c.insurance_claims)}</InfoItem>
          <InfoItem label="On loan">
            {c.hypothecated
              ? `${c.loan_bank ?? 'Yes'} · ${rupees(c.loan_outstanding)} outstanding`
              : yesNo(c.hypothecated)}
          </InfoItem>
          <InfoItem label="Pending challans">
            {c.challan_amount ? rupees(c.challan_amount) : 'None'}
          </InfoItem>
        </div>
      </SectionCard>
      <SectionCard
        title={`Inspection points · ${items.filter((item) => item.grade === 'GOOD').length} good, ${flagged.length} to note`}
      >
        {flagged.length === 0 ? (
          <p className="text-sm text-emerald-700">Every point is good (or not applicable).</p>
        ) : (
          <ul className="divide-y divide-slate-100">
            {flagged.map((item) => (
              <li key={item.id} className="flex items-start justify-between gap-3 py-2">
                <div className="min-w-0">
                  <p className="text-sm text-heading">{item.label}</p>
                  {item.note ? <p className="text-xs text-muted-foreground">{item.note}</p> : null}
                </div>
                <span
                  className={cn(
                    'shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium',
                    item.grade === 'POOR'
                      ? 'bg-rose-50 text-rose-700'
                      : 'bg-amber-50 text-amber-800',
                  )}
                >
                  {item.grade ? pointGradeLabels[item.grade] : ''}
                </span>
              </li>
            ))}
          </ul>
        )}
        {detail.inspection.note ? (
          <p className="mt-3 border-t border-slate-100 pt-2 text-sm text-heading">
            {detail.inspection.note}
          </p>
        ) : null}
        {detail.inspection.photos.length > 0 ? (
          <div className="mt-3 flex flex-wrap gap-2 border-t border-slate-100 pt-2">
            {detail.inspection.photos.map((photo) => (
              <button
                key={photo.id}
                type="button"
                className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1 text-xs text-primary hover:bg-slate-50"
                onClick={() => void openExchangeFile(photo.id)}
              >
                <Paperclip className="size-3" />
                {photo.name ?? 'Photo'}
              </button>
            ))}
          </div>
        ) : null}
      </SectionCard>
    </>
  );
}

// ------------------------------------------------------------------ price and offer
type PriceDialog =
  'propose' | 'approve' | 'return' | 'offer' | 'recheck' | 'accept' | 'reject' | null;

export function ExchangePriceTab({
  detail,
  editable,
}: {
  detail: ExchangeCaseDetail;
  editable: boolean;
}) {
  const [dialog, setDialog] = useState<PriceDialog>(null);
  const price = detail.price;
  const { permissions } = detail;
  const limit = detail.settings.approval_limit;
  const gap = gapPercent(price.expected_value, price.offered_value ?? price.proposed_value);
  const expired =
    detail.status === 'OFFERED' &&
    price.offer_valid_until !== null &&
    price.offer_valid_until < istToday();
  const canPropose =
    editable &&
    Boolean(detail.inspection.inspected_at) &&
    (detail.status === 'INSPECTION_SCHEDULED' ||
      (detail.status === 'EVALUATED' &&
        (price.offer_approval !== 'PENDING' || permissions.is_lead)));
  const canOffer =
    editable &&
    ((detail.status === 'EVALUATED' &&
      (price.offer_approval === 'NOT_NEEDED' || price.offer_approval === 'APPROVED')) ||
      detail.status === 'OFFERED');

  return (
    <div className="space-y-4">
      <SectionCard
        title="Valuation"
        action={
          canPropose ? (
            <Button size="sm" variant="outline" onClick={() => setDialog('propose')}>
              {price.proposed_value ? 'Change price' : 'Propose price'}
            </Button>
          ) : null
        }
      >
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <InfoItem label="Customer expects">{rupees(price.expected_value)}</InfoItem>
          {permissions.is_desk ? (
            <>
              <InfoItem label="Market value">{rupees(price.market_value ?? null)}</InfoItem>
              <InfoItem label="Refurbishment">
                {rupees(price.refurbishment_estimate ?? null)}
              </InfoItem>
            </>
          ) : null}
          <InfoItem label="Our price">
            {rupees(price.proposed_value)}
            {gap !== null && gap > 0 ? (
              <span className="block text-[11px] text-muted-foreground">{gap}% below ask</span>
            ) : null}
          </InfoItem>
          <InfoItem label="Approval">
            <span
              className={cn(
                price.offer_approval === 'PENDING' && 'text-amber-700',
                price.offer_approval === 'RETURNED' && 'text-rose-700',
                price.offer_approval === 'APPROVED' && 'text-emerald-700',
              )}
            >
              {offerApprovalLabels[price.offer_approval] ?? price.offer_approval}
            </span>
            {price.approved_by_name ? (
              <span className="block text-[11px] text-muted-foreground">
                {price.approved_by_name} · {dateTime(price.approved_at)}
              </span>
            ) : null}
          </InfoItem>
          <InfoItem label="Manager’s limit">{rupees(limit)}</InfoItem>
        </div>
        {price.approval_note ? (
          <p
            className={cn(
              'mt-3 rounded-md px-3 py-2 text-xs',
              price.offer_approval === 'RETURNED'
                ? 'bg-rose-50 text-rose-800'
                : 'bg-slate-50 text-slate-700',
            )}
          >
            {price.offer_approval === 'PENDING' ? 'Why: ' : 'Manager: '}
            {price.approval_note}
          </p>
        ) : null}
        {permissions.is_lead &&
        detail.status === 'EVALUATED' &&
        price.offer_approval === 'PENDING' ? (
          <div className="mt-3 flex flex-wrap items-center justify-end gap-2 border-t border-slate-100 pt-3">
            <span className="mr-auto text-xs text-amber-800">
              {price.proposed_by_name ?? 'The executive'} asks for {rupees(price.proposed_value)},
              above your limit of {rupees(limit)}.
            </span>
            <Button size="sm" variant="outline" onClick={() => setDialog('return')}>
              Send back
            </Button>
            <Button size="sm" onClick={() => setDialog('approve')}>
              Approve
            </Button>
          </div>
        ) : null}
        {!detail.inspection.inspected_at &&
        (detail.status === 'REQUESTED' || detail.status === 'INSPECTION_SCHEDULED') ? (
          <p className="mt-3 text-xs text-muted-foreground">
            The price is set after the inspection is done.
          </p>
        ) : null}
      </SectionCard>

      <SectionCard
        title="Offer to the customer"
        action={
          canOffer ? (
            <Button size="sm" onClick={() => setDialog('offer')}>
              {detail.status === 'OFFERED'
                ? expired
                  ? 'Offer again'
                  : 'Revise offer'
                : 'Make offer'}
            </Button>
          ) : editable && detail.status === 'ACCEPTED' ? (
            <Button size="sm" variant="outline" onClick={() => setDialog('recheck')}>
              Lower after re-check
            </Button>
          ) : null
        }
      >
        {price.offered_value ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <InfoItem label="Offered">{rupees(price.offered_value)}</InfoItem>
            <InfoItem label="Valid till">
              <span className={cn(expired && 'font-medium text-rose-700')}>
                {dateOnly(price.offer_valid_until)}
                {expired ? ' · expired' : ''}
              </span>
            </InfoItem>
            <InfoItem label="Customer told">
              {price.customer_informed_at
                ? `${informChannelLabels[price.informed_channel as InformChannel] ?? price.informed_channel ?? ''} · ${dateTime(price.customer_informed_at)}`
                : 'Not recorded'}
            </InfoItem>
            <InfoItem label="Times offered">{price.offer_count}</InfoItem>
            {price.agreed_value ? (
              <InfoItem label="Agreed">
                <span className="text-emerald-700">{rupees(price.agreed_value)}</span>
              </InfoItem>
            ) : null}
            {price.decided_at ? (
              <InfoItem label="Answered">
                {price.decided_by_name ?? '—'} · {dateTime(price.decided_at)}
              </InfoItem>
            ) : null}
            {price.rejection_reason ? (
              <InfoItem label="Why declined" className="col-span-2">
                {price.rejection_reason}
              </InfoItem>
            ) : null}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">No offer made yet.</p>
        )}
        {detail.status === 'OFFERED' && permissions.can_answer ? (
          <div className="mt-3 flex flex-wrap items-center justify-end gap-2 border-t border-slate-100 pt-3">
            <span className="mr-auto text-xs text-muted-foreground">
              What did the customer say?
            </span>
            <Button size="sm" variant="outline" onClick={() => setDialog('reject')}>
              <ThumbsDown className="size-3.5" />
              Declined
            </Button>
            <Button size="sm" disabled={expired} onClick={() => setDialog('accept')}>
              <ThumbsUp className="size-3.5" />
              Accepted
            </Button>
          </div>
        ) : null}
      </SectionCard>

      {dialog === 'propose' ? (
        <ProposeDialog detail={detail} onClose={() => setDialog(null)} />
      ) : null}
      {dialog === 'approve' || dialog === 'return' ? (
        <ApprovalDialog
          detail={detail}
          approve={dialog === 'approve'}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog === 'offer' || dialog === 'recheck' ? (
        <OfferDialog
          detail={detail}
          recheck={dialog === 'recheck'}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog === 'accept' || dialog === 'reject' ? (
        <AnswerDialog
          detail={detail}
          accept={dialog === 'accept'}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </div>
  );
}

function ProposeDialog({ detail, onClose }: { detail: ExchangeCaseDetail; onClose: () => void }) {
  const price = detail.price;
  const [market, setMarket] = useState(inputValue(price.market_value ?? null));
  const [refurb, setRefurb] = useState(inputValue(price.refurbishment_estimate ?? null));
  const [proposed, setProposed] = useState(inputValue(price.proposed_value));
  const [note, setNote] = useState('');
  const save = useExchangeAction(proposeExchangePrice, 'Price saved', onClose);
  const value = numberOrNull(proposed);
  const limit = detail.settings.approval_limit ?? 0;
  const needsApproval = !detail.permissions.is_lead && value !== null && value > limit;
  const suggested =
    numberOrNull(market) !== null
      ? (numberOrNull(market) ?? 0) - (numberOrNull(refurb) ?? 0)
      : null;
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Price the old car"
      description={`Market value less refurbishment and margin. Above ${rupees(limit)} the Exchange Manager approves it first.`}
      size="md"
      submitLabel={needsApproval ? 'Send for approval' : 'Save price'}
      pending={save.isPending}
      submitDisabled={value === null || value <= 0}
      onSubmit={(event) => {
        event.preventDefault();
        if (value === null) return;
        save.mutate({
          caseId: detail.id,
          version: detail.version,
          marketValue: numberOrNull(market),
          refurbishment: numberOrNull(refurb),
          proposedValue: value,
          note: note.trim() || null,
        });
      }}
    >
      <FormDialogSection title="Valuation" columns={2}>
        <FormDialogField label="Market value (₹)">
          <Input
            inputMode="numeric"
            value={market}
            onChange={(event) => setMarket(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Refurbishment (₹)">
          <Input
            inputMode="numeric"
            value={refurb}
            onChange={(event) => setRefurb(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Our price (₹)" required>
          <Input
            inputMode="numeric"
            value={proposed}
            onChange={(event) => setProposed(event.target.value)}
          />
        </FormDialogField>
        <InfoItem label="Customer expects">{rupees(price.expected_value)}</InfoItem>
        {suggested !== null ? (
          <p className="text-xs text-muted-foreground sm:col-span-2">
            Market less refurbishment: {rupees(suggested)} (before your margin).
          </p>
        ) : null}
        {needsApproval ? (
          <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-900 sm:col-span-2">
            Above your limit: the Exchange Manager is asked to approve it.
          </p>
        ) : null}
        <FormDialogField
          label={needsApproval ? 'Why this price' : 'Note'}
          optional
          className="sm:col-span-2"
        >
          <Textarea
            value={note}
            maxLength={2000}
            onChange={(event) => setNote(event.target.value)}
            placeholder="e.g. Strong demand for this model; low km, one owner"
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

function ApprovalDialog({
  detail,
  approve,
  onClose,
}: {
  detail: ExchangeCaseDetail;
  approve: boolean;
  onClose: () => void;
}) {
  const [value, setValue] = useState(inputValue(detail.price.proposed_value));
  const [note, setNote] = useState('');
  const save = useExchangeAction(
    decideExchangeApproval,
    approve ? 'Price approved' : 'Price sent back',
    onClose,
  );
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={approve ? 'Approve the price' : 'Send the price back'}
      description={
        approve
          ? 'Approve as asked, or at a different price. The executive is told and can make the offer.'
          : 'The executive is told why and prices the car again.'
      }
      size="md"
      submitLabel={approve ? 'Approve' : 'Send back'}
      pending={save.isPending}
      submitDisabled={approve ? numberOrNull(value) === null : note.trim().length < 3}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          caseId: detail.id,
          version: detail.version,
          decision: approve ? 'APPROVE' : 'RETURN',
          value: approve ? numberOrNull(value) : null,
          note: note.trim() || null,
        });
      }}
    >
      <FormDialogSection title={approve ? 'Price' : 'Why'} columns={1}>
        {approve ? (
          <FormDialogField label="Approved price (₹)" required>
            <Input
              inputMode="numeric"
              value={value}
              onChange={(event) => setValue(event.target.value)}
            />
          </FormDialogField>
        ) : null}
        <FormDialogField label="Note" required={!approve} optional={approve}>
          <Textarea
            value={note}
            maxLength={500}
            onChange={(event) => setNote(event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

function OfferDialog({
  detail,
  recheck,
  onClose,
}: {
  detail: ExchangeCaseDetail;
  recheck: boolean;
  onClose: () => void;
}) {
  const price = detail.price;
  const [value, setValue] = useState(
    inputValue(recheck ? price.agreed_value : (price.offered_value ?? price.proposed_value)),
  );
  const [validUntil, setValidUntil] = useState(
    addDays(istToday(), detail.settings.offer_valid_days),
  );
  const [channel, setChannel] = useState<InformChannel | ''>('CALL');
  const [note, setNote] = useState('');
  const save = useExchangeAction(
    makeExchangeOffer,
    recheck ? 'New offer made' : 'Offer saved',
    onClose,
  );
  const amount = numberOrNull(value);
  const aboveApproved =
    !detail.permissions.is_lead &&
    amount !== null &&
    price.proposed_value !== null &&
    amount > price.proposed_value;
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={recheck ? 'Lower the offer after the re-check' : 'Offer to the customer'}
      description={
        recheck
          ? 'The car changed since the inspection. The customer answers the new offer again.'
          : 'Record how the customer was told. The Sales Consultant sees the offer.'
      }
      size="md"
      submitLabel="Save offer"
      pending={save.isPending}
      submitDisabled={
        amount === null || amount <= 0 || aboveApproved || (recheck && note.trim().length < 5)
      }
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          caseId: detail.id,
          version: detail.version,
          value: amount,
          validUntil: validUntil || null,
          channel: channel || null,
          note: note.trim() || null,
        });
      }}
    >
      <FormDialogSection title="Offer" columns={2}>
        <FormDialogField label="Offer (₹)" required>
          <Input
            inputMode="numeric"
            value={value}
            onChange={(event) => setValue(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Valid till" required>
          <DatePickerInput
            value={validUntil}
            min={istToday()}
            max={addDays(istToday(), 60)}
            clearable={false}
            aria-label="Valid till"
            onChange={setValidUntil}
          />
        </FormDialogField>
        {aboveApproved ? (
          <p className="rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-800 sm:col-span-2">
            Above the price set ({rupees(price.proposed_value)}). Propose the higher price first.
          </p>
        ) : null}
        <FormDialogField label="Customer told by" optional>
          <Select value={channel} onValueChange={(next) => setChannel(next as InformChannel)}>
            <SelectTrigger className="w-full [&>span]:truncate" aria-label="Customer told by">
              <SelectValue placeholder="Not told yet" />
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
        <FormDialogField
          label={recheck ? 'What changed' : 'Note'}
          required={recheck}
          optional={!recheck}
          className="sm:col-span-2"
        >
          <Textarea
            value={note}
            maxLength={2000}
            onChange={(event) => setNote(event.target.value)}
            placeholder={recheck ? 'e.g. New dent on the left door; 1,200 km more' : undefined}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

export function AnswerDialog({
  detail,
  accept,
  onClose,
}: {
  detail: Pick<ExchangeCaseDetail, 'id' | 'version' | 'case_number'> & {
    price: Pick<ExchangeCaseDetail['price'], 'offered_value' | 'offer_valid_until'>;
  };
  accept: boolean;
  onClose: () => void;
}) {
  const [reason, setReason] = useState('');
  const save = useExchangeAction(
    answerExchangeOffer,
    accept ? 'Offer accepted' : 'Offer declined',
    onClose,
  );
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={accept ? 'The customer accepted' : 'The customer declined'}
      description={
        accept
          ? `${rupees(detail.price.offered_value)} for the old car. The Exchange desk plans the pickup; the value goes on the quotation.`
          : 'The Exchange desk is told. A declined offer can be reopened by the Exchange Manager.'
      }
      size="md"
      submitLabel={accept ? 'Accepted' : 'Declined'}
      destructive={!accept}
      pending={save.isPending}
      submitDisabled={!accept && reason.trim().length < 3}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          caseId: detail.id,
          version: detail.version,
          answer: accept ? 'ACCEPT' : 'REJECT',
          reason: accept ? null : reason.trim(),
        });
      }}
    >
      {accept ? (
        <p className="text-sm text-heading">
          {detail.case_number}: offer valid till {dateOnly(detail.price.offer_valid_until)}.
        </p>
      ) : (
        <FormDialogSection title="Why" columns={1}>
          <FormDialogField label="Customer’s reason" required>
            <Textarea
              value={reason}
              maxLength={500}
              onChange={(event) => setReason(event.target.value)}
              placeholder="e.g. Got a better price from a used-car dealer"
            />
          </FormDialogField>
        </FormDialogSection>
      )}
    </FormDialog>
  );
}

// ------------------------------------------------------------------ papers and pickup
export function ExchangePickupTab({
  detail,
  editable,
}: {
  detail: ExchangeCaseDetail;
  editable: boolean;
}) {
  const [pickup, setPickup] = useState(false);
  const p = detail.pickup;
  const papersEditable =
    editable &&
    (detail.status === 'OFFERED' || detail.status === 'ACCEPTED' || detail.status === 'PICKED_UP');
  return (
    <div className="space-y-4">
      <SectionCard
        title="Taking the old car in"
        action={
          editable && detail.status === 'ACCEPTED' ? (
            <Button size="sm" disabled={!detail.booking} onClick={() => setPickup(true)}>
              Car taken in…
            </Button>
          ) : null
        }
      >
        {p.picked_up_at ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <InfoItem label="Taken in">{dateTime(p.picked_up_at)}</InfoItem>
            <InfoItem label="By">{p.picked_up_by_name ?? '—'}</InfoItem>
            <InfoItem label="Kilometres">
              {p.odometer_km !== null ? `${p.odometer_km.toLocaleString('en-IN')} km` : '—'}
            </InfoItem>
            <InfoItem label="Agreed">{rupees(detail.price.agreed_value)}</InfoItem>
            <InfoItem label="Loan paid off">
              {p.loan_payoff_amount
                ? `${rupees(p.loan_payoff_amount)} to ${p.loan_payoff_bank ?? 'bank'}`
                : 'No loan'}
            </InfoItem>
            <InfoItem label="Credited to booking">
              <span className="text-emerald-700">{rupees(p.credit_amount)}</span>
            </InfoItem>
            {p.shortfall_amount ? (
              <InfoItem label="Customer owes">
                <span className="text-rose-700">{rupees(p.shortfall_amount)}</span>
              </InfoItem>
            ) : null}
          </div>
        ) : detail.status === 'ACCEPTED' ? (
          <div className="space-y-1 text-sm">
            <p className="text-heading">
              Agreed {rupees(detail.price.agreed_value)}
              {detail.checks.hypothecated
                ? `, less the loan of about ${rupees(detail.checks.loan_outstanding)} with ${detail.checks.loan_bank ?? 'the bank'}`
                : ''}
              .
            </p>
            <p className="text-xs text-muted-foreground">
              {detail.booking
                ? `The credit goes to booking ${detail.booking.booking_number}. Delivery will not hand over the new car until the old one is in.`
                : 'Sales books the new car first; the old car is taken in against that booking.'}
            </p>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            Opens once the customer accepts the offer.
          </p>
        )}
      </SectionCard>
      <PapersCard detail={detail} editable={papersEditable} />
      {pickup ? <PickupDialog detail={detail} onClose={() => setPickup(false)} /> : null}
    </div>
  );
}

function PapersCard({ detail, editable }: { detail: ExchangeCaseDetail; editable: boolean }) {
  const save = useExchangeAction(setExchangePapers, 'Papers updated');
  const upload = useExchangeUpload(detail);
  const [busyPaper, setBusyPaper] = useState<string | null>(null);
  const loan = Boolean(detail.checks.hypothecated);
  const visible = detail.pickup.papers.filter((paper) => !paper.loan_only || loan);
  const groups: Array<{ title: string; papers: ExchangePaper[] }> = [
    { title: 'At pickup', papers: visible.filter((paper) => paper.needed_for === 'PICKUP') },
    {
      title: 'For the RC transfer',
      papers: visible.filter((paper) => paper.needed_for === 'TRANSFER'),
    },
  ];
  const setState = (paper: ExchangePaper, state: PaperState, fileId?: string | null) => {
    setBusyPaper(paper.id);
    save.mutate(
      {
        caseId: detail.id,
        version: detail.version,
        items: [{ id: paper.id, state, file_id: fileId ?? null }],
      },
      { onSettled: () => setBusyPaper(null) },
    );
  };
  const received = visible.filter((paper) => paper.received || paper.not_applicable).length;
  return (
    <SectionCard title={`Papers · ${received} of ${visible.length}`}>
      <div className="space-y-4">
        {groups.map((group) => (
          <div key={group.title}>
            <p className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {group.title}
            </p>
            <ul className="divide-y divide-slate-100 rounded-lg border border-slate-100">
              {group.papers.map((paper) => {
                const done = paper.received || paper.not_applicable;
                return (
                  <li key={paper.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
                    {done ? (
                      <CheckCircle2 className="size-4 shrink-0 text-emerald-600" />
                    ) : (
                      <CircleDashed
                        className={cn(
                          'size-4 shrink-0',
                          paper.optional ? 'text-slate-400' : 'text-rose-500',
                        )}
                      />
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="text-sm text-heading">
                        {paper.label}
                        {paper.optional ? (
                          <span className="ml-1 text-[11px] text-muted-foreground">
                            (if available)
                          </span>
                        ) : null}
                      </p>
                      <p className="text-[11px] text-muted-foreground">
                        {paper.not_applicable
                          ? 'Not needed'
                          : paper.received
                            ? `Received ${dateTime(paper.received_at)}${paper.received_by_name ? ` · ${paper.received_by_name}` : ''}`
                            : 'Not received'}
                      </p>
                    </div>
                    {paper.file_id ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => void openExchangeFile(paper.file_id!)}
                      >
                        <FileText className="size-3.5" />
                        {paper.file_name ?? 'File'}
                      </Button>
                    ) : null}
                    {editable ? (
                      <div className="flex gap-1">
                        {!paper.received ? (
                          <>
                            <FilePickButton
                              label="Upload"
                              busy={busyPaper === paper.id && (upload.isPending || save.isPending)}
                              onFile={(file) => {
                                setBusyPaper(paper.id);
                                upload.mutate(file, {
                                  onSuccess: (uploaded) => setState(paper, 'RECEIVED', uploaded.id),
                                  onError: () => setBusyPaper(null),
                                });
                              }}
                            />
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={save.isPending}
                              onClick={() => setState(paper, 'RECEIVED')}
                            >
                              Received
                            </Button>
                          </>
                        ) : null}
                        {!done &&
                        (paper.optional ||
                          paper.code === 'FORM_28' ||
                          paper.code === 'INSURANCE_COPY') ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={save.isPending}
                            onClick={() => setState(paper, 'NOT_NEEDED')}
                          >
                            Not needed
                          </Button>
                        ) : null}
                        {done ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={save.isPending}
                            onClick={() => setState(paper, 'OPEN')}
                          >
                            Undo
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </div>
    </SectionCard>
  );
}

function PickupDialog({ detail, onClose }: { detail: ExchangeCaseDetail; onClose: () => void }) {
  const now = localDateTime(new Date().toISOString());
  const [date, setDate] = useState(now.date);
  const [time, setTime] = useState(now.time);
  const [odometer, setOdometer] = useState(inputValue(detail.vehicle?.odometer_km));
  const [same, setSame] = useState(false);
  const [payoff, setPayoff] = useState(inputValue(detail.checks.loan_outstanding));
  const [bank, setBank] = useState(detail.checks.loan_bank ?? '');
  const [paidOn, setPaidOn] = useState(istToday());
  const [note, setNote] = useState('');
  const [requestId] = useState(() => crypto.randomUUID());
  const save = useExchangeAction(completeExchangePickup, 'Old car taken in', onClose);
  const loan = Boolean(detail.checks.hypothecated);
  const agreed = detail.price.agreed_value ?? 0;
  const payoffAmount = loan ? (numberOrNull(payoff) ?? 0) : 0;
  const credit = Math.max(agreed - payoffAmount, 0);
  const shortfall = Math.max(payoffAmount - agreed, 0);
  const missing = detail.pickup.papers_missing_pickup;
  const km = numberOrNull(odometer);
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="The old car is taken in"
      description="The credit is posted to the booking and Delivery is told the old car is in."
      size="lg"
      submitLabel={`Taken in · credit ${rupees(credit)}`}
      pending={save.isPending}
      submitDisabled={
        !same ||
        km === null ||
        missing.length > 0 ||
        (loan && (payoffAmount <= 0 || bank.trim().length < 2))
      }
      onSubmit={(event) => {
        event.preventDefault();
        if (km === null) return;
        save.mutate({
          caseId: detail.id,
          version: detail.version,
          pickup: {
            picked_up_at: new Date(`${date}T${time}:00${IST}`).toISOString(),
            odometer_km: km,
            condition_same: same,
            loan_payoff_amount: loan ? payoffAmount : null,
            loan_payoff_bank: loan ? bank.trim() : null,
            loan_payoff_at: loan ? paidOn : null,
            note: note.trim() || null,
            request_id: requestId,
          },
        });
      }}
    >
      {missing.length > 0 ? (
        <p className="rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-800">
          Papers still missing: {missing.join(', ')}. Mark them received on the Pickup tab first.
        </p>
      ) : null}
      <FormDialogSection title="Re-check" columns={2}>
        <FormDialogField label="Date" required>
          <DatePickerInput
            value={date}
            max={istToday()}
            clearable={false}
            aria-label="Taken in on"
            onChange={setDate}
          />
        </FormDialogField>
        <FormDialogField label="Time" required>
          <Input type="time" value={time} onChange={(event) => setTime(event.target.value)} />
        </FormDialogField>
        <FormDialogField label="Kilometres now" required>
          <Input
            inputMode="numeric"
            value={odometer}
            onChange={(event) => setOdometer(event.target.value)}
          />
        </FormDialogField>
        <label className="flex items-start gap-2 text-sm text-heading sm:col-span-2">
          <Checkbox checked={same} onCheckedChange={(checked) => setSame(Boolean(checked))} />
          The car is in the condition we inspected (no new damage, keys and papers as listed). If
          not, close this and lower the offer instead.
        </label>
      </FormDialogSection>
      {loan ? (
        <FormDialogSection title="Loan payoff" columns={2}>
          <FormDialogField label="Paid to bank (₹)" required>
            <Input
              inputMode="numeric"
              value={payoff}
              onChange={(event) => setPayoff(event.target.value)}
            />
          </FormDialogField>
          <FormDialogField label="Bank" required>
            <Input value={bank} maxLength={120} onChange={(event) => setBank(event.target.value)} />
          </FormDialogField>
          <FormDialogField label="Paid on">
            <DatePickerInput
              value={paidOn}
              max={istToday()}
              aria-label="Paid on"
              onChange={setPaidOn}
            />
          </FormDialogField>
        </FormDialogSection>
      ) : null}
      <FormDialogSection title="Credit" columns={2}>
        <InfoItem label="Agreed">{rupees(agreed)}</InfoItem>
        <InfoItem label="Less loan">{rupees(payoffAmount)}</InfoItem>
        <InfoItem label="Credited to booking">
          <span className="text-emerald-700">{rupees(credit)}</span>
        </InfoItem>
        {shortfall > 0 ? (
          <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-900 sm:col-span-2">
            The loan is more than the price: the customer owes {rupees(shortfall)}. Sales collects
            it.
          </p>
        ) : null}
        <FormDialogField label="Note" optional className="sm:col-span-2">
          <Input value={note} maxLength={2000} onChange={(event) => setNote(event.target.value)} />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

// ------------------------------------------------------------------ RC transfer
export function ExchangeTransferTab({
  detail,
  editable,
}: {
  detail: ExchangeCaseDetail;
  editable: boolean;
}) {
  const t = detail.transfer;
  const [submitDate, setSubmitDate] = useState(istToday());
  const [office, setOffice] = useState(t.office ?? '');
  const [doneDate, setDoneDate] = useState(istToday());
  const [file, setFile] = useState<UploadedFile | null>(null);
  const upload = useExchangeUpload(detail);
  const save = useExchangeAction(recordExchangeRcTransfer, (input) =>
    input.action === 'SUBMIT' ? 'Transfer filed' : 'RC transferred: exchange completed',
  );
  const missing = detail.pickup.papers_missing_transfer;
  if (detail.status === 'COMPLETED')
    return (
      <SectionCard title="RC transfer">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <InfoItem label="Filed">{dateOnly(t.submitted_on)}</InfoItem>
          <InfoItem label="RTO office">{t.office ?? '—'}</InfoItem>
          <InfoItem label="Transferred">{dateOnly(t.transferred_on)}</InfoItem>
          <InfoItem label="Sent to the yard">{dateTime(t.sent_to_yard_at)}</InfoItem>
          {t.new_rc_file_id ? (
            <InfoItem label="New RC">
              <button
                type="button"
                className="text-primary hover:underline"
                onClick={() => void openExchangeFile(t.new_rc_file_id!)}
              >
                {t.new_rc_file_name ?? 'Open'}
              </button>
            </InfoItem>
          ) : null}
        </div>
      </SectionCard>
    );
  if (detail.status !== 'PICKED_UP')
    return (
      <SectionCard title="RC transfer">
        <p className="text-sm text-muted-foreground">
          Opens once the old car is taken in. The car is the dealer&apos;s once the RC is in its
          name; then it goes to the used-car yard.
        </p>
      </SectionCard>
    );
  return (
    <div className="space-y-4">
      <SectionCard title="1. File the transfer at the RTO">
        {t.submitted_on ? (
          <p className="text-sm text-heading">
            Filed at {t.office} on {dateOnly(t.submitted_on)}.
          </p>
        ) : editable ? (
          <div className="space-y-3">
            {missing.length > 0 ? (
              <p className="rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-800">
                Papers still missing: {missing.join(', ')}.
              </p>
            ) : null}
            <div className="grid gap-3 sm:grid-cols-[180px_1fr_auto] sm:items-end">
              <FormDialogField label="Filed on" required>
                <DatePickerInput
                  value={submitDate}
                  max={istToday()}
                  clearable={false}
                  aria-label="Filed on"
                  onChange={setSubmitDate}
                />
              </FormDialogField>
              <FormDialogField label="RTO office" required>
                <Input
                  value={office}
                  maxLength={120}
                  placeholder="e.g. KA-01 Koramangala"
                  onChange={(event) => setOffice(event.target.value)}
                />
              </FormDialogField>
              <Button
                disabled={save.isPending || missing.length > 0 || office.trim().length < 2}
                onClick={() =>
                  save.mutate({
                    caseId: detail.id,
                    version: detail.version,
                    action: 'SUBMIT',
                    date: submitDate,
                    office: office.trim(),
                    fileId: null,
                    note: null,
                  })
                }
              >
                Filed
              </Button>
            </div>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">Not filed yet.</p>
        )}
      </SectionCard>
      <SectionCard title="2. RC in the dealer's name">
        {!t.submitted_on ? (
          <p className="text-sm text-muted-foreground">After the transfer is filed.</p>
        ) : editable ? (
          <div className="grid gap-3 sm:grid-cols-[180px_1fr_auto] sm:items-end">
            <FormDialogField label="Transferred on" required>
              <DatePickerInput
                value={doneDate}
                min={t.submitted_on}
                max={istToday()}
                clearable={false}
                aria-label="Transferred on"
                onChange={setDoneDate}
              />
            </FormDialogField>
            <FormDialogField label="New RC" required>
              {file ? (
                <span className="inline-flex items-center gap-1 text-sm text-heading">
                  <Paperclip className="size-3.5" />
                  {file.name}
                </span>
              ) : (
                <FilePickButton
                  label="Upload new RC"
                  busy={upload.isPending}
                  onFile={(picked) => upload.mutate(picked, { onSuccess: setFile })}
                />
              )}
            </FormDialogField>
            <Button
              disabled={save.isPending || !file}
              onClick={() =>
                save.mutate({
                  caseId: detail.id,
                  version: detail.version,
                  action: 'COMPLETE',
                  date: doneDate,
                  office: null,
                  fileId: file?.id ?? null,
                  note: null,
                })
              }
            >
              Transferred · send to yard
            </Button>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">Waiting for the RTO.</p>
        )}
      </SectionCard>
    </div>
  );
}
