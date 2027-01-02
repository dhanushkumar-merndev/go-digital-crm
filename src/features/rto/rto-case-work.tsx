'use client';

import {
  BadgeCheck,
  Ban,
  CircleAlert,
  CircleCheck,
  Eye,
  FilePlus2,
  FileUp,
  Loader2,
  Pencil,
  Plus,
  Send,
  X,
} from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import {
  FormDialog,
  FormDialogCheckbox,
  FormDialogField,
  FormDialogSection,
} from '@/components/shared/form-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { DatePickerInput } from '@/components/ui/date-picker-input';
import { Input } from '@/components/ui/input';
import { Progress } from '@/components/ui/progress';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import {
  addRtoPayment,
  buyerTypeLabels,
  buyerTypes,
  feeCodeLabels,
  feeCodes,
  fuelLabels,
  fuels,
  paymentModeLabels,
  paymentModes,
  plateStageLabels,
  rcStageLabels,
  registrationTypeLabels,
  registrationTypes,
  rtoVahanStep,
  rupees,
  updateRtoCaseDetails,
  updateRtoPlateRc,
  voidRtoPayment,
  type CaseDetailsPatch,
  type FeeCode,
  type PlateRcAction,
  type RtoCaseDetail,
  type RtoPaymentMode,
  type VahanAction,
} from './rto-api';
import { RtoMessageDialog, openRtoFile, useRtoDocumentUpload } from './rto-case-documents';
import {
  InfoItem,
  SectionCard,
  dateOnly,
  dateTime,
  formatRegistration,
  inputValue,
  numberOrNull,
  todayIso,
  useRtoAction,
} from './rto-case-shared';

// The working tabs of an RTO case: what goes on the application, tax and fees, Vahan, and the
// number plate and RC card. Every change goes through an RTO RPC; the server repeats each check.

const applicationEditable = (detail: RtoCaseDetail) =>
  detail.status === 'DOCUMENTS' || detail.status === 'QUERY_RAISED';

// ------------------------------------------------------------------ a step with a few fields
type StepField =
  | {
      key: string;
      label: string;
      kind: 'text';
      required?: boolean;
      placeholder?: string;
      hint?: string;
    }
  | { key: string; label: string; kind: 'textarea'; required?: boolean; placeholder?: string }
  | { key: string; label: string; kind: 'date'; required?: boolean; future?: boolean }
  | { key: string; label: string; kind: 'checkbox'; description?: string }
  | { key: string; label: string; kind: 'file'; hint?: string };

function RtoFileField({
  label,
  file,
  onChange,
}: {
  label: string;
  file: File | null;
  onChange: (file: File | null) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <div className="flex h-9 items-center gap-2 rounded-md border border-input bg-white px-2.5">
      <input
        ref={inputRef}
        type="file"
        className="hidden"
        accept="application/pdf,image/jpeg,image/png,image/webp"
        aria-label={label}
        onChange={(event) => {
          onChange(event.target.files?.[0] ?? null);
          event.target.value = '';
        }}
      />
      <Button
        type="button"
        variant="secondary"
        size="sm"
        className="h-6 shrink-0 gap-1.5 px-2 text-xs"
        onClick={() => inputRef.current?.click()}
      >
        <FileUp className="size-3.5" />
        {file ? 'Replace' : 'Choose file'}
      </Button>
      <span
        className={cn(
          'min-w-0 flex-1 truncate text-xs',
          file ? 'text-heading' : 'text-muted-foreground',
        )}
        title={file?.name}
      >
        {file ? file.name : 'PDF, JPG, PNG or WebP (max 15 MB)'}
      </span>
      {file ? (
        <button
          type="button"
          aria-label={`Remove ${label}`}
          onClick={() => onChange(null)}
          className="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
        >
          <X className="size-3.5" />
        </button>
      ) : null}
    </div>
  );
}

export type StepSpec = {
  title: string;
  description?: string;
  submitLabel: string;
  fields: StepField[];
  initial?: Record<string, string | boolean>;
  destructive?: boolean;
};

/**
 * One dialog for every small step (application number, query, number, plate, RC…). A file field
 * is uploaded to the case first and its id passed on, so the step and the file land together.
 */
export function StepDialog({
  detail,
  spec,
  pending,
  onClose,
  onSubmit,
}: {
  detail: Pick<RtoCaseDetail, 'organization_id' | 'id' | 'branch_id'>;
  spec: StepSpec;
  pending: boolean;
  onClose: () => void;
  onSubmit: (values: Record<string, string | boolean | null>) => void;
}) {
  const [values, setValues] = useState<Record<string, string | boolean>>(() => {
    const start: Record<string, string | boolean> = {};
    for (const field of spec.fields) {
      start[field.key] =
        spec.initial?.[field.key] ??
        (field.kind === 'checkbox'
          ? false
          : // A date in the future (valid till) starts empty: today would end it at once.
            field.kind === 'date' && !field.future
            ? todayIso()
            : '');
    }
    return start;
  });
  const [files, setFiles] = useState<Record<string, File | null>>({});
  const upload = useRtoDocumentUpload({
    organizationId: detail.organization_id,
    caseId: detail.id,
    branchId: detail.branch_id,
  });
  const missing = spec.fields.some(
    (field) => 'required' in field && field.required && !String(values[field.key] ?? '').trim(),
  );
  const busy = pending || upload.isPending;
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={spec.title}
      description={spec.description}
      size="md"
      destructive={spec.destructive}
      submitLabel={spec.submitLabel}
      pending={busy}
      submitDisabled={missing}
      onSubmit={async (event) => {
        event.preventDefault();
        const result: Record<string, string | boolean | null> = {};
        for (const field of spec.fields) {
          if (field.kind === 'file') {
            const file = files[field.key];
            result[field.key] = file
              ? ((await upload.mutateAsync({ file }).catch(() => null))?.objectFileId ?? null)
              : null;
            if (file && !result[field.key]) return;
          } else {
            const value = values[field.key];
            result[field.key] = typeof value === 'string' ? value.trim() || null : value;
          }
        }
        onSubmit(result);
      }}
    >
      <FormDialogSection title="Details" columns={1}>
        {spec.fields.map((field) => {
          if (field.kind === 'checkbox')
            return (
              <FormDialogCheckbox
                key={field.key}
                checked={Boolean(values[field.key])}
                onCheckedChange={(checked) =>
                  setValues((current) => ({ ...current, [field.key]: checked }))
                }
                label={field.label}
                description={field.description}
              />
            );
          return (
            <FormDialogField
              key={field.key}
              label={field.label}
              required={'required' in field ? field.required : undefined}
              optional={!('required' in field) || !field.required}
              hint={'hint' in field ? field.hint : undefined}
            >
              {field.kind === 'date' ? (
                <DatePickerInput
                  value={String(values[field.key] ?? '')}
                  max={field.future ? undefined : todayIso()}
                  min={field.future ? todayIso() : undefined}
                  clearable={false}
                  aria-label={field.label}
                  onChange={(value) => setValues((current) => ({ ...current, [field.key]: value }))}
                />
              ) : field.kind === 'textarea' ? (
                <Textarea
                  value={String(values[field.key] ?? '')}
                  maxLength={500}
                  placeholder={field.placeholder}
                  onChange={(event) =>
                    setValues((current) => ({ ...current, [field.key]: event.target.value }))
                  }
                />
              ) : field.kind === 'file' ? (
                <RtoFileField
                  label={field.label}
                  file={files[field.key] ?? null}
                  onChange={(next) => setFiles((current) => ({ ...current, [field.key]: next }))}
                />
              ) : (
                <Input
                  value={String(values[field.key] ?? '')}
                  maxLength={120}
                  placeholder={field.placeholder}
                  onChange={(event) =>
                    setValues((current) => ({ ...current, [field.key]: event.target.value }))
                  }
                />
              )}
            </FormDialogField>
          );
        })}
      </FormDialogSection>
    </FormDialog>
  );
}

function Check({ done, children }: { done: boolean; children: ReactNode }) {
  return (
    <li className="flex items-start gap-2 text-sm">
      {done ? (
        <CircleCheck className="mt-0.5 size-4 shrink-0 text-emerald-600" />
      ) : (
        <CircleAlert className="mt-0.5 size-4 shrink-0 text-amber-600" />
      )}
      <span className={done ? 'text-heading-soft' : 'text-heading'}>{children}</span>
    </li>
  );
}

// ------------------------------------------------------------------ overview: the application
export function RtoDetailsCard({ detail, editable }: { detail: RtoCaseDetail; editable: boolean }) {
  const [editing, setEditing] = useState(false);
  const canEdit = editable && applicationEditable(detail);
  return (
    <SectionCard
      title="On the application"
      action={
        canEdit ? (
          <Button
            variant="outline"
            size="sm"
            className="h-7 gap-1 text-xs"
            onClick={() => setEditing(true)}
          >
            <Pencil className="size-3" />
            Edit
          </Button>
        ) : null
      }
    >
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <InfoItem label="Registration">{registrationTypeLabels[detail.registration_type]}</InfoItem>
        <InfoItem label="Buyer">{buyerTypeLabels[detail.buyer_type]}</InfoItem>
        <InfoItem label="Name on invoice">{detail.buyer_name ?? '—'}</InfoItem>
        <InfoItem label="Address" className="col-span-2 sm:col-span-3">
          {detail.buyer_address ?? '—'}
        </InfoItem>
        <InfoItem label="RTO office">
          {detail.office ? `${detail.office.code} · ${detail.office.name}` : 'Not chosen'}
        </InfoItem>
        <InfoItem label="Invoice value">{rupees(detail.invoice_value)}</InfoItem>
        <InfoItem label="Fuel">
          {detail.fuel ? (fuelLabels[detail.fuel] ?? detail.fuel) : '—'}
        </InfoItem>
        <InfoItem label="Loan bank (hypothecation)">
          {detail.loan.case_bank ?? detail.loan.bank ?? 'No loan'}
        </InfoItem>
        <InfoItem label="Choice number">
          {detail.choice.number
            ? `${formatRegistration(detail.choice.number)} · ${rupees(detail.choice.fee)} · till ${dateOnly(detail.choice.valid_until)}`
            : 'None'}
        </InfoItem>
      </div>
      {!canEdit && editable ? (
        <p className="mt-3 text-[11px] text-muted-foreground">
          The application is on Vahan. These change only when the RTO raises a query.
        </p>
      ) : null}
      {editing ? <DetailsDialog detail={detail} onClose={() => setEditing(false)} /> : null}
    </SectionCard>
  );
}

function DetailsDialog({ detail, onClose }: { detail: RtoCaseDetail; onClose: () => void }) {
  const [form, setForm] = useState({
    registration_type: detail.registration_type,
    buyer_type: detail.buyer_type,
    buyer_name: detail.buyer_name ?? '',
    buyer_address: detail.buyer_address ?? '',
    rto_office_id: detail.office?.id ?? '',
    invoice_value: inputValue(detail.invoice_value),
    fuel: detail.fuel ?? '',
    hypothecation_bank: detail.loan.case_bank ?? '',
    choice_number: detail.choice.number ?? '',
    choice_fee: inputValue(detail.choice.fee),
    choice_valid_until: detail.choice.valid_until ?? '',
  });
  const save = useRtoAction(updateRtoCaseDetails, 'Saved', onClose);
  const set = (key: keyof typeof form, value: string) =>
    setForm((current) => ({ ...current, [key]: value }));
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="What goes on the application"
      description="The checklist and the fee estimate follow the registration type, buyer and office."
      size="lg"
      submitLabel="Save"
      pending={save.isPending}
      onSubmit={(event) => {
        event.preventDefault();
        const details: CaseDetailsPatch = {
          registration_type: form.registration_type,
          buyer_type: form.buyer_type,
          buyer_name: form.buyer_name.trim() || null,
          buyer_address: form.buyer_address.trim() || null,
          rto_office_id: form.rto_office_id || null,
          invoice_value: numberOrNull(form.invoice_value),
          fuel: form.fuel || null,
          hypothecation_bank: form.hypothecation_bank.trim() || null,
          choice_number: form.choice_number.trim() || null,
          choice_fee: numberOrNull(form.choice_fee),
          choice_valid_until: form.choice_valid_until || null,
        };
        save.mutate({ caseId: detail.id, version: detail.version, details });
      }}
    >
      <FormDialogSection title="Registration" columns={2}>
        <FormDialogField label="Type" required className="sm:col-span-2">
          <Select
            value={form.registration_type}
            onValueChange={(value) => set('registration_type', String(value))}
          >
            <SelectTrigger className="w-full" aria-label="Registration type">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {registrationTypes.map((type) => (
                <SelectItem key={type} value={type}>
                  {registrationTypeLabels[type]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="RTO office" required>
          <Select
            value={form.rto_office_id || 'none'}
            onValueChange={(value) => set('rto_office_id', value === 'none' ? '' : String(value))}
          >
            <SelectTrigger className="w-full" aria-label="RTO office">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="none">Not chosen</SelectItem>
              {detail.offices.map((office) => (
                <SelectItem key={office.id} value={office.id}>
                  {office.code} · {office.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField
          label="Fuel"
          hint="Road tax depends on it; electric cars are often exempt."
        >
          <Select
            value={form.fuel || 'none'}
            onValueChange={(value) => set('fuel', value === 'none' ? '' : String(value))}
          >
            <SelectTrigger className="w-full" aria-label="Fuel">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="none">Not set</SelectItem>
              {fuels.map((fuel) => (
                <SelectItem key={fuel} value={fuel}>
                  {fuelLabels[fuel]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Invoice value (₹)" hint="Road tax is a percent of this.">
          <Input
            inputMode="decimal"
            value={form.invoice_value}
            onChange={(event) => set('invoice_value', event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Loan bank on the RC" optional hint="Form 34 is asked for when set.">
          <Input
            value={form.hypothecation_bank}
            maxLength={160}
            placeholder={detail.loan.bank ?? 'e.g. HDFC Bank'}
            onChange={(event) => set('hypothecation_bank', event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
      <FormDialogSection title="Buyer, as on the invoice" columns={2}>
        <FormDialogField label="Buyer">
          <Select
            value={form.buyer_type}
            onValueChange={(value) => set('buyer_type', String(value))}
          >
            <SelectTrigger className="w-full" aria-label="Buyer">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {buyerTypes.map((type) => (
                <SelectItem key={type} value={type}>
                  {buyerTypeLabels[type]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Name" required>
          <Input
            value={form.buyer_name}
            maxLength={160}
            onChange={(event) => set('buyer_name', event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Address" required className="sm:col-span-2">
          <Textarea
            value={form.buyer_address}
            maxLength={500}
            onChange={(event) => set('buyer_address', event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
      <FormDialogSection title="Choice number (optional)" columns={2}>
        <FormDialogField label="Number won in the e-auction" optional>
          <Input
            value={form.choice_number}
            maxLength={20}
            placeholder="e.g. KA03MX0007"
            onChange={(event) => set('choice_number', event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Auction fee (₹)" optional>
          <Input
            inputMode="decimal"
            value={form.choice_fee}
            onChange={(event) => set('choice_fee', event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Allotment valid till" optional>
          <DatePickerInput
            value={form.choice_valid_until}
            aria-label="Allotment valid till"
            onChange={(value) => set('choice_valid_until', value)}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

// ------------------------------------------------------------------ tax and fees
export function RtoFeesTab({ detail, editable }: { detail: RtoCaseDetail; editable: boolean }) {
  const [paying, setPaying] = useState(false);
  const [voiding, setVoiding] = useState<string | null>(null);
  const canPay =
    editable && ['DOCUMENTS', 'QUERY_RAISED', 'SUBMITTED', 'TEMPORARY'].includes(detail.status);
  const canVoid = editable && applicationEditable(detail);
  const voidLine = useRtoAction(voidRtoPayment, 'Fee line voided', () => setVoiding(null));
  const { money } = detail;
  return (
    <div className="space-y-4">
      <SectionCard
        title={`Estimate${detail.estimate.state_code ? ` · ${detail.estimate.state_code} rates` : ''}`}
      >
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Fee</TableHead>
                <TableHead className="text-right">Rate</TableHead>
                <TableHead className="text-right">Amount</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {detail.estimate.lines.map((line) => (
                <TableRow key={`${line.fee_code}-${line.name}`}>
                  <TableCell className="text-sm">{line.name}</TableCell>
                  <TableCell className="text-right text-xs text-muted-foreground">
                    {line.percent ? `${line.percent}% of ${rupees(detail.invoice_value)}` : 'Fixed'}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{rupees(line.amount)}</TableCell>
                </TableRow>
              ))}
              <TableRow>
                <TableCell className="font-medium">Total estimate</TableCell>
                <TableCell />
                <TableCell className="text-right font-medium tabular-nums">
                  {rupees(detail.estimate.total)}
                </TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </div>
        <p className="mt-2 text-[11px] text-muted-foreground">
          From the RTO Manager’s fee rates. What Vahan actually charges is what you record below.
        </p>
      </SectionCard>

      <SectionCard
        title="Paid"
        action={
          canPay ? (
            <Button size="sm" className="h-7 gap-1 text-xs" onClick={() => setPaying(true)}>
              <FilePlus2 className="size-3.5" />
              Record payment
            </Button>
          ) : null
        }
      >
        {detail.payments.length === 0 ? (
          <p className="py-4 text-center text-sm text-muted-foreground">
            Nothing paid yet. Road tax has to be paid before the application goes on Vahan.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Fee</TableHead>
                  <TableHead>Paid on</TableHead>
                  <TableHead>Receipt / challan</TableHead>
                  <TableHead className="text-right">Amount</TableHead>
                  <TableHead className="w-8" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {detail.payments.map((payment) => (
                  <TableRow key={payment.id} className="hover:bg-slate-50/80">
                    <TableCell className="text-sm">
                      {payment.name}
                      <span className="block text-[11px] text-muted-foreground">
                        {paymentModeLabels[payment.payment_mode]} · {payment.created_by_name ?? ''}
                      </span>
                    </TableCell>
                    <TableCell className="text-xs">{dateOnly(payment.paid_on)}</TableCell>
                    <TableCell className="text-xs">
                      {payment.reference ?? '—'}
                      {payment.receipt_file_id && detail.permissions.can_download ? (
                        <button
                          type="button"
                          className="ml-1.5 inline-flex items-center gap-0.5 text-primary hover:underline"
                          onClick={() => void openRtoFile(payment.receipt_file_id!)}
                        >
                          <Eye className="size-3" />
                          receipt
                        </button>
                      ) : null}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {rupees(payment.amount)}
                    </TableCell>
                    <TableCell>
                      {canVoid ? (
                        <Button
                          variant="ghost"
                          size="icon"
                          className="size-7 text-rose-700"
                          aria-label={`Void ${payment.name}`}
                          onClick={() => setVoiding(payment.id)}
                        >
                          <Ban className="size-3.5" />
                        </Button>
                      ) : null}
                    </TableCell>
                  </TableRow>
                ))}
                <TableRow>
                  <TableCell className="font-medium">Total paid</TableCell>
                  <TableCell colSpan={2} className="text-xs text-muted-foreground">
                    {money.tax_paid_at
                      ? `Road tax paid ${dateTime(money.tax_paid_at)}`
                      : 'Road tax not paid yet'}
                  </TableCell>
                  <TableCell className="text-right font-medium tabular-nums">
                    {rupees(money.paid)}
                  </TableCell>
                  <TableCell />
                </TableRow>
              </TableBody>
            </Table>
          </div>
        )}
      </SectionCard>

      {detail.permissions.is_lead ? (
        <SectionCard title="Collected vs paid (RTO Manager only)">
          <div className="space-y-3">
            <div className="grid grid-cols-3 gap-3">
              <InfoItem label="Collected on the quotation">{rupees(money.quoted)}</InfoItem>
              <InfoItem label="Paid to the RTO">{rupees(money.paid)}</InfoItem>
              <InfoItem label="Difference">
                <span
                  className={cn(
                    'tabular-nums',
                    money.difference !== null && money.difference < 0 && 'text-rose-700',
                    money.difference !== null && money.difference >= 0 && 'text-emerald-700',
                  )}
                >
                  {money.difference === null ? 'After road tax is paid' : rupees(money.difference)}
                </span>
              </InfoItem>
            </div>
            {money.quoted !== null && money.quoted > 0 && money.paid !== null ? (
              <div className="space-y-1 border-t border-slate-100 pt-2.5">
                <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>Paid vs quotation RTO line</span>
                  <span className="font-medium tabular-nums text-heading">
                    {Math.round((money.paid / money.quoted) * 100)}%
                  </span>
                </div>
                <Progress
                  className="h-2 bg-slate-100"
                  value={Math.min(Math.round((money.paid / money.quoted) * 100), 100)}
                />
              </div>
            ) : null}
          </div>
          {money.quoted === null ? (
            <p className="mt-2 text-[11px] text-muted-foreground">
              The booking’s quotation had no RTO line.
            </p>
          ) : null}
        </SectionCard>
      ) : null}

      {paying ? <PaymentDialog detail={detail} onClose={() => setPaying(false)} /> : null}
      {voiding ? (
        <StepDialog
          detail={detail}
          spec={{
            title: 'Void this fee line',
            description:
              'For a line recorded by mistake. It stays on the timeline with the reason.',
            submitLabel: 'Void line',
            destructive: true,
            fields: [{ key: 'reason', label: 'Why', kind: 'textarea', required: true }],
          }}
          pending={voidLine.isPending}
          onClose={() => setVoiding(null)}
          onSubmit={(values) =>
            voidLine.mutate({
              caseId: detail.id,
              version: detail.version,
              paymentId: voiding,
              reason: String(values.reason ?? ''),
            })
          }
        />
      ) : null}
    </div>
  );
}

type PaymentDraftLine = {
  fee_code: FeeCode;
  name: string;
  amount: string;
  include: boolean;
  custom?: boolean;
};

function PaymentDialog({ detail, onClose }: { detail: RtoCaseDetail; onClose: () => void }) {
  const paidCodes = new Set(detail.payments.map((payment) => payment.fee_code));
  const unpaidEstimateLines: PaymentDraftLine[] = detail.estimate.lines
    .filter((line) => !paidCodes.has(line.fee_code as FeeCode))
    .map((line) => ({
      fee_code: (feeCodes as readonly string[]).includes(line.fee_code)
        ? (line.fee_code as FeeCode)
        : ('OTHER' as FeeCode),
      name: line.name,
      amount: inputValue(Math.round(line.amount)),
      include: true,
    }));
  const allEstimatePaid = unpaidEstimateLines.length === 0;
  const [lines, setLines] = useState<PaymentDraftLine[]>(() =>
    unpaidEstimateLines.length > 0
      ? unpaidEstimateLines
      : [
          {
            fee_code: 'OTHER',
            name: feeCodeLabels.OTHER,
            amount: '',
            include: true,
            custom: true,
          },
        ],
  );
  const [paidOn, setPaidOn] = useState(todayIso());
  const [mode, setMode] = useState<RtoPaymentMode>('ONLINE');
  const [reference, setReference] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const upload = useRtoDocumentUpload({
    organizationId: detail.organization_id,
    caseId: detail.id,
    branchId: detail.branch_id,
  });
  const pay = useRtoAction(addRtoPayment, 'Payment recorded', onClose);
  const chosen = lines.filter(
    (line) => line.include && line.name.trim().length > 0 && (numberOrNull(line.amount) ?? 0) > 0,
  );
  const total = chosen.reduce((sum, line) => sum + (numberOrNull(line.amount) ?? 0), 0);
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Record tax and fees paid"
      description="As paid on Vahan or at the counter. Correct each amount to what the receipt shows."
      size="lg"
      submitLabel={`Record ${rupees(total)}`}
      pending={pay.isPending || upload.isPending}
      submitDisabled={chosen.length === 0 || !reference.trim()}
      onSubmit={async (event) => {
        event.preventDefault();
        const receipt = file
          ? (await upload.mutateAsync({ file }).catch(() => null))?.objectFileId
          : null;
        if (file && !receipt) return;
        pay.mutate({
          caseId: detail.id,
          version: detail.version,
          lines: chosen.map((line) => ({
            fee_code: line.fee_code,
            name: line.name.trim(),
            amount: numberOrNull(line.amount) ?? 0,
          })),
          paidOn,
          mode,
          reference: reference.trim(),
          receiptFileId: receipt ?? null,
        });
      }}
    >
      <FormDialogSection title="Fees" columns={1}>
        {allEstimatePaid ? (
          <p className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-muted-foreground">
            All estimated fees are already recorded. Enter any additional fee or challan balance
            below.
          </p>
        ) : null}
        <ul className="space-y-2.5">
          {lines.map((line, index) => (
            <li
              key={`${line.fee_code}-${index}`}
              className="flex flex-wrap items-center gap-2 sm:flex-nowrap"
            >
              <Checkbox
                aria-label={`Include ${line.name}`}
                checked={line.include}
                onCheckedChange={(checked) =>
                  setLines((current) =>
                    current.map((row, i) =>
                      i === index ? { ...row, include: Boolean(checked) } : row,
                    ),
                  )
                }
              />
              {line.custom ? (
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <Select
                    value={line.fee_code}
                    onValueChange={(value) => {
                      const code = value as FeeCode;
                      setLines((current) =>
                        current.map((row, i) =>
                          i === index
                            ? {
                                ...row,
                                fee_code: code,
                                name: feeCodeLabels[code],
                              }
                            : row,
                        ),
                      );
                    }}
                  >
                    <SelectTrigger
                      className="h-9 w-44 shrink-0 text-xs [&>span]:truncate"
                      aria-label={`Fee type ${index + 1}`}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {feeCodes.map((code) => (
                        <SelectItem key={code} value={code}>
                          {feeCodeLabels[code]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Input
                    className="h-9 min-w-0 flex-1 text-xs"
                    placeholder="Fee label"
                    maxLength={120}
                    aria-label={`Fee label ${index + 1}`}
                    value={line.name}
                    onChange={(event) =>
                      setLines((current) =>
                        current.map((row, i) =>
                          i === index ? { ...row, name: event.target.value } : row,
                        ),
                      )
                    }
                  />
                </div>
              ) : (
                <span className="min-w-0 flex-1 truncate text-sm text-heading">{line.name}</span>
              )}
              <div className="relative w-32 shrink-0">
                <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-xs text-muted-foreground">
                  ₹
                </span>
                <Input
                  className="h-9 pl-6 text-right tabular-nums"
                  inputMode="decimal"
                  placeholder="0"
                  aria-label={`${line.name} amount`}
                  value={line.amount}
                  onChange={(event) =>
                    setLines((current) =>
                      current.map((row, i) =>
                        i === index ? { ...row, amount: event.target.value } : row,
                      ),
                    )
                  }
                />
              </div>
              {line.custom && lines.length > 1 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-8 shrink-0 text-slate-400 hover:text-rose-600"
                  aria-label={`Remove ${line.name}`}
                  onClick={() => setLines((current) => current.filter((_, i) => i !== index))}
                >
                  <X className="size-3.5" />
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="w-fit gap-1.5"
          onClick={() =>
            setLines((current) => [
              ...current,
              {
                fee_code: 'OTHER',
                name: feeCodeLabels.OTHER,
                amount: '',
                include: true,
                custom: true,
              },
            ])
          }
        >
          <Plus className="size-3.5" />
          Add another fee
        </Button>
      </FormDialogSection>
      <FormDialogSection title="Payment" columns={2}>
        <FormDialogField label="Paid on" required>
          <DatePickerInput
            value={paidOn}
            max={todayIso()}
            clearable={false}
            aria-label="Paid on"
            onChange={setPaidOn}
          />
        </FormDialogField>
        <FormDialogField label="How" required>
          <Select value={mode} onValueChange={(value) => setMode(value as RtoPaymentMode)}>
            <SelectTrigger className="w-full [&>span]:truncate" aria-label="Payment mode">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {paymentModes.map((value) => (
                <SelectItem key={value} value={value}>
                  {paymentModeLabels[value]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Vahan receipt / e-challan no." required>
          <Input
            value={reference}
            maxLength={120}
            placeholder="e.g. KA2612VHN00912"
            onChange={(event) => setReference(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Receipt file" optional>
          <RtoFileField label="Receipt file" file={file} onChange={setFile} />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

// ------------------------------------------------------------------ Vahan
const vahanSpecs: Record<VahanAction, StepSpec> = {
  SUBMIT: {
    title: 'Apply on Vahan',
    description: 'After uploading the papers and paying on Vahan, enter the application number.',
    submitLabel: 'Mark applied',
    fields: [
      { key: 'application_number', label: 'Application number', kind: 'text', required: true },
      { key: 'submitted_on', label: 'Applied on', kind: 'date', required: true },
    ],
  },
  QUERY: {
    title: 'The RTO raised a query',
    description: 'The case goes back to you to fix; the Sales Consultant is told.',
    submitLabel: 'Record query',
    fields: [
      {
        key: 'reason',
        label: 'What the RTO asked',
        kind: 'textarea',
        required: true,
        placeholder: 'e.g. Form 21 stamp not clear; address proof name mismatch',
      },
    ],
  },
  RESUBMIT: {
    title: 'Query answered — resubmit',
    submitLabel: 'Resubmit',
    fields: [{ key: 'note', label: 'What was fixed', kind: 'textarea' }],
  },
  TEMPORARY: {
    title: 'Temporary registration issued',
    description: 'A valid temporary registration lets Delivery hand the car over.',
    submitLabel: 'Save temporary registration',
    fields: [
      { key: 'tr_number', label: 'Temporary registration number', kind: 'text', required: true },
      { key: 'issued_on', label: 'Issued on', kind: 'date', required: true },
      {
        key: 'valid_until',
        label: 'Valid till (blank = office default)',
        kind: 'date',
        future: true,
      },
    ],
  },
  REGISTER: {
    title: 'Number allotted',
    description: 'Sales, Delivery and Customer 360 see it at once. Delivery is cleared.',
    submitLabel: 'Save number',
    fields: [
      {
        key: 'registration_number',
        label: 'Registration number',
        kind: 'text',
        required: true,
        placeholder: 'KA03MX1234 or 26BH1234AA',
      },
      { key: 'registered_on', label: 'Allotted on', kind: 'date', required: true },
    ],
  },
  TR_HANDED: {
    title: 'Temporary registration handed over',
    description: 'The customer registers the car in their state. This completes the case.',
    submitLabel: 'Complete case',
    fields: [{ key: 'note', label: 'Note', kind: 'textarea' }],
  },
  CORRECT: {
    title: 'Correct the registration number',
    description: 'Only when it was typed wrong. The old number stays on the timeline.',
    submitLabel: 'Correct number',
    destructive: true,
    fields: [
      { key: 'registration_number', label: 'Right number', kind: 'text', required: true },
      { key: 'reason', label: 'Why', kind: 'textarea', required: true },
    ],
  },
};

export function RtoVahanTab({ detail, editable }: { detail: RtoCaseDetail; editable: boolean }) {
  const [step, setStep] = useState<VahanAction | null>(null);
  const [message, setMessage] = useState(false);
  const run = useRtoAction(
    rtoVahanStep,
    (input) =>
      ({
        SUBMIT: 'Applied on Vahan',
        QUERY: 'Query recorded — Sales is told',
        RESUBMIT: 'Resubmitted',
        TEMPORARY: 'Temporary registration saved',
        REGISTER: 'Number saved — Sales and Delivery are told',
        TR_HANDED: 'Case completed',
        CORRECT: 'Number corrected',
      })[input.action],
    () => setStep(null),
  );
  const { vahan, status } = detail;
  const docsDone = detail.documents
    .filter((doc) => doc.required)
    .every((doc) => doc.status === 'VERIFIED' || doc.status === 'RECEIVED');
  const actions: Array<{
    action: VahanAction;
    label: string;
    primary?: boolean;
    disabled?: boolean;
  }> = [];
  if (editable) {
    if (status === 'DOCUMENTS' || (status === 'TEMPORARY' && !vahan.application_number))
      actions.push({
        action: 'SUBMIT',
        label: 'Apply on Vahan',
        primary: true,
        disabled: detail.blockers.length > 0,
      });
    if (status === 'SUBMITTED') {
      actions.push({ action: 'REGISTER', label: 'Number allotted', primary: true });
      actions.push({ action: 'QUERY', label: 'RTO raised a query' });
    }
    if (status === 'QUERY_RAISED')
      actions.push({ action: 'RESUBMIT', label: 'Answered — resubmit', primary: true });
    if (status === 'TEMPORARY' && vahan.application_number)
      actions.push({ action: 'REGISTER', label: 'Number allotted', primary: true });
    if (['DOCUMENTS', 'SUBMITTED', 'QUERY_RAISED'].includes(status))
      actions.push({ action: 'TEMPORARY', label: 'Temporary registration issued' });
    if (status === 'TEMPORARY' && detail.registration_type === 'TEMPORARY')
      actions.push({ action: 'TR_HANDED', label: 'Handed over — customer registers' });
    if ((status === 'REGISTERED' || status === 'COMPLETED') && detail.permissions.is_lead)
      actions.push({ action: 'CORRECT', label: 'Correct number…' });
  }
  const trDaysLeft = vahan.tr_valid_until ? daysUntil(vahan.tr_valid_until, todayIso()) : null;
  return (
    <div className="space-y-4">
      {status === 'DOCUMENTS' || status === 'QUERY_RAISED' ? (
        <SectionCard title="Before it can go on Vahan">
          <ul className="space-y-1.5">
            <Check done={Boolean(detail.car.allocated?.chassis_number)}>
              Car allocated by Inventory
              {detail.car.allocated?.chassis_number
                ? ` · chassis ${detail.car.allocated.chassis_number}`
                : ''}
            </Check>
            <Check done={Boolean(detail.insurance?.insured)}>
              Insured
              {detail.insurance?.insured
                ? ` · ${detail.insurance.insurer ?? ''} ${detail.insurance.policy_number ?? ''}`
                : ' — the Insurance desk issues or checks the policy'}
            </Check>
            <Check done={docsDone}>Papers collected and checked</Check>
            <Check done={Boolean(detail.money.tax_paid_at)}>Road tax and fees paid</Check>
            <Check done={Boolean(detail.office)}>RTO office chosen</Check>
          </ul>
        </SectionCard>
      ) : null}
      {status === 'QUERY_RAISED' && vahan.query_reason ? (
        <div className="rounded-xl border border-rose-200 bg-rose-50/70 p-4 text-sm text-rose-900">
          <p className="font-medium">The RTO asked ({dateTime(vahan.query_raised_at)})</p>
          <p className="mt-1">{vahan.query_reason}</p>
        </div>
      ) : null}
      <SectionCard title="Vahan">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <InfoItem label="Application no.">{vahan.application_number ?? '—'}</InfoItem>
          <InfoItem label="Applied">{dateTime(vahan.submitted_at)}</InfoItem>
          <InfoItem label="Queries">{vahan.query_count}</InfoItem>
          <InfoItem label="Temporary registration">
            {vahan.tr_number ? (
              <>
                {vahan.tr_number}
                <span
                  className={cn(
                    'block text-[11px]',
                    trDaysLeft !== null && trDaysLeft < 0
                      ? 'text-rose-700'
                      : trDaysLeft !== null && trDaysLeft <= 7
                        ? 'text-amber-700'
                        : 'text-muted-foreground',
                  )}
                >
                  {trDaysLeft !== null && trDaysLeft < 0
                    ? `Expired ${dateOnly(vahan.tr_valid_until)}`
                    : `Valid till ${dateOnly(vahan.tr_valid_until)}`}
                </span>
              </>
            ) : (
              '—'
            )}
          </InfoItem>
          <InfoItem label="Registration number">
            {vahan.registration_number ? (
              <span className="text-base font-semibold tracking-wide text-heading">
                {formatRegistration(vahan.registration_number)}
              </span>
            ) : (
              '—'
            )}
          </InfoItem>
          <InfoItem label="Allotted">{dateTime(vahan.registered_at)}</InfoItem>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {detail.cleared ? (
            <Badge variant="success" className="gap-1 rounded px-2 py-0.5 text-[11px]">
              <BadgeCheck className="size-3" />
              Cleared for delivery
            </Badge>
          ) : (
            <Badge variant="secondary" className="rounded px-2 py-0.5 text-[11px]">
              Not cleared for delivery yet
            </Badge>
          )}
          {editable && (vahan.registration_number || (vahan.tr_number && detail.cleared)) ? (
            <Button
              variant="outline"
              size="sm"
              className="h-7 gap-1 text-xs"
              onClick={() => setMessage(true)}
            >
              <Send className="size-3.5" />
              Send number to customer
            </Button>
          ) : null}
        </div>
      </SectionCard>
      {actions.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {actions.map((item) => (
            <Button
              key={item.action}
              variant={item.primary ? 'default' : 'outline'}
              disabled={item.disabled || run.isPending}
              onClick={() => setStep(item.action)}
            >
              {item.label}
            </Button>
          ))}
        </div>
      ) : null}
      {actions.some((item) => item.action === 'SUBMIT' && item.disabled) ? (
        <p className="text-xs text-muted-foreground">Waiting on: {detail.blockers.join('; ')}.</p>
      ) : null}
      {step ? (
        <StepDialog
          detail={detail}
          spec={{
            ...vahanSpecs[step],
            initial:
              step === 'CORRECT'
                ? { registration_number: vahan.registration_number ?? '' }
                : undefined,
          }}
          pending={run.isPending}
          onClose={() => setStep(null)}
          onSubmit={(values) =>
            run.mutate({
              caseId: detail.id,
              version: detail.version,
              action: step,
              data: Object.fromEntries(
                Object.entries(values).map(([key, value]) => [
                  key,
                  value === null ? null : String(value),
                ]),
              ),
            })
          }
        />
      ) : null}
      <RtoMessageDialog caseId={detail.id} kind="NUMBER" open={message} onOpenChange={setMessage} />
    </div>
  );
}

/** Whole days from `today` to `date` (both YYYY-MM-DD); negative once it has passed. */
function daysUntil(date: string, today: string) {
  return Math.round(
    (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000,
  );
}

// ------------------------------------------------------------------ number plate and RC
export const plateRcSpecs: Record<PlateRcAction, StepSpec> = {
  PLATE_ORDERED: {
    title: 'Number plate ordered',
    submitLabel: 'Save',
    fields: [
      { key: 'vendor', label: 'HSRP vendor', kind: 'text', placeholder: 'e.g. Rosmerta, Utsav' },
      { key: 'order_number', label: 'Order number', kind: 'text' },
      { key: 'on', label: 'Ordered on', kind: 'date', required: true },
    ],
  },
  PLATE_RECEIVED: {
    title: 'Number plate received',
    submitLabel: 'Save',
    fields: [{ key: 'on', label: 'Received on', kind: 'date', required: true }],
  },
  PLATE_FITTED: {
    title: 'Number plate fitted',
    description: 'A photo of the fitted plate helps if the RTO asks.',
    submitLabel: 'Save',
    fields: [
      { key: 'on', label: 'Fitted on', kind: 'date', required: true },
      { key: 'photo_file_id', label: 'Photo of the fitted plate', kind: 'file' },
    ],
  },
  FITMENT_UPLOADED: {
    title: 'Fitment uploaded on Vahan',
    submitLabel: 'Save',
    fields: [{ key: 'on', label: 'Uploaded on', kind: 'date', required: true }],
  },
  RC_DISPATCHED: {
    title: 'RC card posted by the RTO',
    submitLabel: 'Save',
    fields: [
      { key: 'on', label: 'Posted on', kind: 'date', required: true },
      { key: 'tracking', label: 'Speed Post / tracking no.', kind: 'text' },
      {
        key: 'sent_direct',
        label: 'Sent straight to the customer',
        kind: 'checkbox',
        description: 'The case completes once the plate fitment is uploaded too.',
      },
    ],
  },
  RC_RECEIVED: {
    title: 'RC card received at the showroom',
    description: 'The Sales Consultant is told it is ready to hand over.',
    submitLabel: 'Save',
    fields: [{ key: 'on', label: 'Received on', kind: 'date', required: true }],
  },
  RC_HANDED: {
    title: 'RC card handed over',
    submitLabel: 'Save',
    fields: [
      { key: 'on', label: 'Handed over on', kind: 'date', required: true },
      {
        key: 'handed_to',
        label: 'Given to',
        kind: 'text',
        placeholder: 'Customer, or who collected it',
      },
      { key: 'ack_file_id', label: 'Signed acknowledgement', kind: 'file' },
    ],
  },
};

export function RtoPlateRcTab({ detail, editable }: { detail: RtoCaseDetail; editable: boolean }) {
  const [step, setStep] = useState<PlateRcAction | null>(null);
  const [message, setMessage] = useState(false);
  const run = useRtoAction(
    updateRtoPlateRc,
    (input, result) =>
      result.completed > 0 ? 'Saved — the case is complete' : `${plateRcSpecsTitle(input.action)}`,
    () => setStep(null),
  );
  const { plate, rc } = detail;
  const working = editable && detail.status === 'REGISTERED';
  if (!['REGISTERED', 'COMPLETED'].includes(detail.status))
    return (
      <p className="rounded-md border border-dashed p-8 text-center text-sm text-muted-foreground">
        The number plate and RC card come after the registration number is allotted.
      </p>
    );
  const plateSteps: Array<{
    action: PlateRcAction;
    label: string;
    at: string | null;
    extra?: string | null;
  }> = [
    {
      action: 'PLATE_ORDERED',
      label: 'Ordered',
      at: plate.ordered_at,
      extra: [plate.vendor, plate.order_number].filter(Boolean).join(' · ') || null,
    },
    { action: 'PLATE_RECEIVED', label: 'Received', at: plate.received_at },
    { action: 'PLATE_FITTED', label: 'Fitted', at: plate.fitted_at },
    {
      action: 'FITMENT_UPLOADED',
      label: 'Fitment uploaded on Vahan',
      at: plate.fitment_uploaded_at,
    },
  ];
  const rcSteps: Array<{
    action: PlateRcAction;
    label: string;
    at: string | null;
    extra?: string | null;
  }> = [
    {
      action: 'RC_DISPATCHED',
      label: rc.sent_direct ? 'Posted to the customer' : 'Posted by the RTO',
      at: rc.dispatched_at,
      extra: rc.tracking,
    },
    ...(rc.sent_direct
      ? []
      : [
          { action: 'RC_RECEIVED' as const, label: 'Received at showroom', at: rc.received_at },
          {
            action: 'RC_HANDED' as const,
            label: 'Handed over',
            at: rc.handed_at,
            extra: rc.handed_to,
          },
        ]),
  ];
  const nextPlate = plateSteps.find((item) => !item.at);
  const nextRc = rcSteps.find((item) => !item.at);
  const stepList = (items: typeof plateSteps, next: (typeof plateSteps)[number] | undefined) => (
    <ol className="space-y-2">
      {items.map((item) => (
        <li key={item.action} className="flex items-center gap-3 text-sm">
          {item.at ? (
            <CircleCheck className="size-4 shrink-0 text-emerald-600" />
          ) : (
            <span className="size-4 shrink-0 rounded-full border-2 border-slate-300" />
          )}
          <span className={cn('flex-1', item.at ? 'text-heading' : 'text-muted-foreground')}>
            {item.label}
            {item.extra ? (
              <span className="text-xs text-muted-foreground"> · {item.extra}</span>
            ) : null}
          </span>
          <span className="text-xs text-muted-foreground">{item.at ? dateOnly(item.at) : ''}</span>
          {working && next?.action === item.action ? (
            <Button
              size="sm"
              className="h-7 text-xs"
              disabled={run.isPending}
              onClick={() => setStep(item.action)}
            >
              {run.isPending && run.variables?.action === item.action ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : null}
              Mark {item.label.charAt(0).toLowerCase() + item.label.slice(1)}
            </Button>
          ) : null}
        </li>
      ))}
    </ol>
  );
  return (
    <div className="space-y-4">
      <SectionCard
        title={`Number plate (HSRP)${plate.stage ? ` · ${plateStageLabels[plate.stage] ?? plate.stage}` : ''}`}
      >
        {stepList(plateSteps, nextPlate)}
        {plate.photo_file_id && detail.permissions.can_download ? (
          <Button
            variant="link"
            size="sm"
            className="mt-2 h-auto p-0 text-xs"
            onClick={() => void openRtoFile(plate.photo_file_id!)}
          >
            View plate photo
          </Button>
        ) : null}
      </SectionCard>
      <SectionCard
        title={`RC card${rc.stage ? ` · ${rcStageLabels[rc.stage] ?? rc.stage}` : ''}`}
        action={
          working && rc.received_at && !rc.handed_at ? (
            <Button
              variant="outline"
              size="sm"
              className="h-7 gap-1 text-xs"
              onClick={() => setMessage(true)}
            >
              <Send className="size-3.5" />
              Tell customer it is ready
            </Button>
          ) : null
        }
      >
        {stepList(rcSteps, nextRc)}
        {rc.ack_file_id && detail.permissions.can_download ? (
          <Button
            variant="link"
            size="sm"
            className="mt-2 h-auto p-0 text-xs"
            onClick={() => void openRtoFile(rc.ack_file_id!)}
          >
            View signed acknowledgement
          </Button>
        ) : null}
      </SectionCard>
      {detail.status === 'COMPLETED' ? (
        <p className="text-xs text-emerald-700">
          Plate fitted and RC with the customer — case complete.
        </p>
      ) : null}
      {step ? (
        <StepDialog
          detail={detail}
          spec={plateRcSpecs[step]}
          pending={run.isPending}
          onClose={() => setStep(null)}
          onSubmit={(values) =>
            run.mutate({
              caseIds: [detail.id],
              action: step,
              data: values,
              version: detail.version,
            })
          }
        />
      ) : null}
      <RtoMessageDialog
        caseId={detail.id}
        kind="RC_READY"
        open={message}
        onOpenChange={setMessage}
      />
    </div>
  );
}

function plateRcSpecsTitle(action: PlateRcAction) {
  return plateRcSpecs[action].title;
}
