'use client';

import { useMutation } from '@tanstack/react-query';
import { BadgeIndianRupee, CheckCircle2, Eye, FileCheck2 } from 'lucide-react';
import { useState } from 'react';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { Button } from '@/components/ui/button';
import { DatePickerInput } from '@/components/ui/date-picker-input';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toast';
import { uploadOperationalCaseDocument } from '@/features/operations/operational-case-api';
import {
  financeErrorText,
  recordFinanceDisbursement,
  recordFinanceDo,
  recordFinancePayout,
  rupees,
  type FinanceCaseDetail,
} from './finance-api';
import { openFinanceFile } from './finance-case-documents';
import {
  InfoItem,
  SectionCard,
  dateOnly,
  dateTime,
  inputValue,
  numberOrNull,
  todayIso,
  useFinanceAction,
  useInvalidateFinance,
} from './finance-case-shared';

export function FinanceCaseMoney({
  detail,
  editable,
}: {
  detail: FinanceCaseDetail;
  editable: boolean;
}) {
  const [dialog, setDialog] = useState<'do' | 'disburse' | 'payout' | null>(null);
  const chosen = detail.applications.find((app) => app.id === detail.chosen_application_id) ?? null;
  const canDo = editable && ['APPROVED', 'DO_RECEIVED'].includes(detail.status);
  const payments = detail.booking.payments;

  return (
    <div className="space-y-4">
      <SectionCard title="Chosen offer">
        {chosen ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <InfoItem label="Lender">{chosen.lender_name}</InfoItem>
            <InfoItem label="Sanctioned">{rupees(chosen.sanctioned_amount)}</InfoItem>
            <InfoItem label="Rate · tenure">
              {chosen.interest_rate ?? '—'}% · {chosen.tenure_months ?? '—'} mo
            </InfoItem>
            <InfoItem label="EMI">{rupees(chosen.emi)}</InfoItem>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            No offer chosen yet. Choose an approved offer on the Applications tab.
          </p>
        )}
      </SectionCard>

      <SectionCard
        title="Delivery Order (DO)"
        action={
          canDo ? (
            <Button
              size="sm"
              variant={detail.do.number ? 'outline' : 'default'}
              onClick={() => setDialog('do')}
            >
              <FileCheck2 className="size-3.5" />
              {detail.do.number ? 'Correct DO' : 'DO received'}
            </Button>
          ) : null
        }
      >
        {detail.do.number ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <InfoItem label="DO number">{detail.do.number}</InfoItem>
            <InfoItem label="DO amount">{rupees(detail.do.amount)}</InfoItem>
            <InfoItem label="DO date">{dateOnly(detail.do.date)}</InfoItem>
            <InfoItem label="Hypothecation">{detail.do.hypothecation_bank ?? '—'}</InfoItem>
            {detail.do.file_id && detail.permissions.can_download ? (
              <Button
                variant="link"
                size="sm"
                className="h-auto justify-start p-0 text-xs"
                onClick={() => void openFinanceFile(detail.do.file_id!)}
              >
                <Eye className="size-3.5" />
                Open DO copy
              </Button>
            ) : null}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            When the bank sends the DO, record it here. Finance is then cleared for delivery and the
            Sales Consultant is told.
          </p>
        )}
        {detail.finance_cleared ? (
          <p className="mt-3 inline-flex items-center gap-1.5 rounded-md bg-emerald-50 px-2 py-1 text-xs font-medium text-emerald-800">
            <CheckCircle2 className="size-3.5" />
            Finance cleared for delivery
          </p>
        ) : null}
      </SectionCard>

      <SectionCard
        title="Disbursement"
        action={
          canDo ? (
            <Button size="sm" onClick={() => setDialog('disburse')}>
              <BadgeIndianRupee className="size-3.5" />
              Loan paid out
            </Button>
          ) : null
        }
      >
        {detail.disbursement.amount !== null ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <InfoItem label="Disbursed">{rupees(detail.disbursement.amount)}</InfoItem>
            <InfoItem label="On">{dateTime(detail.disbursement.at)}</InfoItem>
            <InfoItem label="UTR">{detail.disbursement.utr ?? '—'}</InfoItem>
            <InfoItem label="Booking payment">
              {detail.disbursement.payment_id
                ? 'Posted to the booking'
                : 'Not posted (nothing due)'}
            </InfoItem>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            Recording the disbursement completes the case and adds a Finance payment to the booking,
            so the balance due updates on its own.
          </p>
        )}
        {payments ? (
          <div className="mt-3 grid grid-cols-3 gap-3 rounded-lg bg-slate-50 p-3">
            <InfoItem label="Booking value">{rupees(payments.payable ?? null)}</InfoItem>
            <InfoItem label="Paid so far">{rupees(payments.paid ?? null)}</InfoItem>
            <InfoItem label="Balance due">{rupees(payments.balance ?? null)}</InfoItem>
          </div>
        ) : null}
      </SectionCard>

      {detail.payout ? (
        <SectionCard
          title="Lender payout"
          action={
            detail.permissions.is_lead && detail.status !== 'CANCELLED' ? (
              <Button size="sm" variant="outline" onClick={() => setDialog('payout')}>
                Update payout
              </Button>
            ) : null
          }
        >
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <InfoItem label="Payout %">
              {detail.payout.percent === null ? '—' : `${detail.payout.percent}%`}
            </InfoItem>
            <InfoItem label="Expected">{rupees(detail.payout.expected)}</InfoItem>
            <InfoItem label="Received">{rupees(detail.payout.received)}</InfoItem>
            <InfoItem label="Received on">{dateOnly(detail.payout.received_at)}</InfoItem>
          </div>
          {detail.payout.reference ? (
            <p className="mt-2 text-xs text-muted-foreground">
              Reference: {detail.payout.reference}
            </p>
          ) : null}
          <p className="mt-2 text-[11px] text-muted-foreground">
            Only Finance Managers see payout.
          </p>
        </SectionCard>
      ) : null}

      {dialog === 'do' ? (
        <DoDialog
          detail={detail}
          lender={chosen?.lender_name ?? null}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog === 'disburse' ? (
        <DisburseDialog detail={detail} onClose={() => setDialog(null)} />
      ) : null}
      {dialog === 'payout' ? (
        <PayoutDialog detail={detail} onClose={() => setDialog(null)} />
      ) : null}
    </div>
  );
}

function DoDialog({
  detail,
  lender,
  onClose,
}: {
  detail: FinanceCaseDetail;
  lender: string | null;
  onClose: () => void;
}) {
  const chosen = detail.applications.find((app) => app.id === detail.chosen_application_id);
  const [number, setNumber] = useState(detail.do.number ?? '');
  const [amount, setAmount] = useState(
    inputValue(detail.do.amount ?? chosen?.sanctioned_amount ?? detail.loan.loan_amount),
  );
  const [date, setDate] = useState(detail.do.date ?? todayIso());
  const [bank, setBank] = useState(detail.do.hypothecation_bank ?? lender ?? '');
  const [file, setFile] = useState<File | null>(null);
  const invalidate = useInvalidateFinance();
  const save = useMutation({
    meta: { toast: false },
    mutationFn: async () => {
      const fileId = file
        ? await uploadOperationalCaseDocument({
            organizationId: detail.organization_id,
            record: { id: detail.id, branch_id: detail.branch_id, resource_type: 'finance_case' },
            file,
          })
        : null;
      return recordFinanceDo({
        caseId: detail.id,
        version: detail.version,
        number: number.trim(),
        amount: numberOrNull(amount) ?? 0,
        date,
        fileId,
        hypothecationBank: bank.trim() || null,
      });
    },
    onSuccess: () => {
      toast.add({
        type: 'success',
        title: 'DO recorded — finance cleared',
        description: 'Sales and Delivery can now see the car is cleared.',
      });
      invalidate();
      onClose();
    },
    onError: (error) => {
      toast.add({ type: 'error', title: 'Not saved', description: financeErrorText(error) });
      invalidate();
    },
  });
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title="Delivery Order received"
      description="The bank's DO confirms the loan is sanctioned for this car. Finance is then cleared for delivery."
      size="md"
      submitLabel="Save DO"
      pending={save.isPending}
      submitDisabled={!number.trim() || numberOrNull(amount) === null || !date}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      <FormDialogSection title="DO" columns={2}>
        <FormDialogField label="DO number" required>
          <Input
            value={number}
            maxLength={80}
            onChange={(event) => setNumber(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="DO amount ₹" required>
          <Input
            inputMode="decimal"
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="DO date" required>
          <DatePickerInput value={date} max={todayIso()} onChange={setDate} aria-label="DO date" />
        </FormDialogField>
        <FormDialogField label="Hypothecation to" hint="Printed on the RC by RTO">
          <Input value={bank} maxLength={160} onChange={(event) => setBank(event.target.value)} />
        </FormDialogField>
        <FormDialogField label="DO copy" optional className="sm:col-span-2">
          <Input
            type="file"
            accept="application/pdf,image/jpeg,image/png,image/webp"
            onChange={(event) => setFile(event.target.files?.[0] ?? null)}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

function DisburseDialog({ detail, onClose }: { detail: FinanceCaseDetail; onClose: () => void }) {
  const chosen = detail.applications.find((app) => app.id === detail.chosen_application_id);
  const [requestId] = useState(() => crypto.randomUUID());
  const [amount, setAmount] = useState(
    inputValue(detail.do.amount ?? chosen?.sanctioned_amount ?? detail.loan.loan_amount),
  );
  const [date, setDate] = useState(todayIso());
  const [utr, setUtr] = useState('');
  const balance = detail.booking.payments?.balance ?? null;
  const value = numberOrNull(amount);
  const save = useFinanceAction(
    recordFinanceDisbursement,
    (_input, result) =>
      result.replayed ? 'Already recorded' : 'Disbursement recorded — the case is complete',
    onClose,
  );
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Loan paid out"
      description="Closes the case as Disbursed and adds a Finance payment to the booking."
      size="md"
      submitLabel="Record disbursement"
      pending={save.isPending}
      submitDisabled={value === null || value <= 0 || !date}
      onSubmit={(event) => {
        event.preventDefault();
        const now = new Date();
        const at =
          date === todayIso() ? now.toISOString() : new Date(`${date}T12:00:00`).toISOString();
        save.mutate({
          caseId: detail.id,
          version: detail.version,
          amount: value ?? 0,
          disbursedAt: at,
          utr: utr.trim() || null,
          requestId,
        });
      }}
    >
      <FormDialogSection title="Payout from the bank" columns={2}>
        <FormDialogField label="Amount ₹" required>
          <Input
            inputMode="decimal"
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Date" required>
          <DatePickerInput
            value={date}
            max={todayIso()}
            onChange={setDate}
            aria-label="Disbursal date"
          />
        </FormDialogField>
        <FormDialogField label="UTR / reference" optional className="sm:col-span-2">
          <Input value={utr} maxLength={80} onChange={(event) => setUtr(event.target.value)} />
        </FormDialogField>
      </FormDialogSection>
      {balance !== null && value !== null && value > balance ? (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          The booking has {rupees(balance)} left to pay, so only that much is added to its payments.
          The full {rupees(value)} is kept on the case.
        </p>
      ) : null}
    </FormDialog>
  );
}

function PayoutDialog({ detail, onClose }: { detail: FinanceCaseDetail; onClose: () => void }) {
  const payout = detail.payout;
  const base = detail.disbursement.amount ?? detail.do.amount ?? detail.loan.loan_amount;
  const [percent, setPercent] = useState(inputValue(payout?.percent));
  const [expected, setExpected] = useState(inputValue(payout?.expected));
  const [received, setReceived] = useState(inputValue(payout?.received));
  const [receivedAt, setReceivedAt] = useState(payout?.received_at ?? '');
  const [reference, setReference] = useState(payout?.reference ?? '');
  const pct = numberOrNull(percent);
  const worked = pct !== null && base ? Math.round((base * pct) / 100) : null;
  const save = useFinanceAction(recordFinancePayout, 'Payout saved', onClose);
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Lender payout"
      description="What the bank pays the dealership for this loan. Only Finance Managers see it."
      size="md"
      submitLabel="Save payout"
      pending={save.isPending}
      submitDisabled={numberOrNull(received) !== null && !receivedAt}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          caseId: detail.id,
          percent: pct,
          expected: numberOrNull(expected) ?? worked,
          received: numberOrNull(received),
          receivedAt: receivedAt || null,
          reference: reference.trim() || null,
        });
      }}
    >
      <FormDialogSection title="Payout" columns={2}>
        <FormDialogField label="Payout %" hint="From the lender's rate card">
          <Input
            inputMode="decimal"
            value={percent}
            onChange={(event) => setPercent(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField
          label="Expected ₹"
          hint={worked !== null ? `Leave empty for ${rupees(worked)}` : undefined}
        >
          <Input
            inputMode="decimal"
            value={expected}
            onChange={(event) => setExpected(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Received ₹" optional>
          <Input
            inputMode="decimal"
            value={received}
            onChange={(event) => setReceived(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Received on" optional>
          <DatePickerInput
            value={receivedAt}
            max={todayIso()}
            clearable
            onChange={setReceivedAt}
            aria-label="Payout received on"
          />
        </FormDialogField>
        <FormDialogField label="Reference" optional className="sm:col-span-2">
          <Input
            value={reference}
            maxLength={120}
            onChange={(event) => setReference(event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}
