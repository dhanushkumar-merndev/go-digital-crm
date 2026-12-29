'use client';

import { Plus, Settings2, Undo2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { FormDialog } from '@/components/shared/form-dialog';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DatePickerInput } from '@/components/ui/date-picker-input';
import { istToday } from '@/components/ui/day-picker';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { formatCurrency, formatDate } from '@/lib/format';
import {
  addBill,
  billingErrors,
  cancelBill,
  paymentMethods,
  recordPayment,
  reversePayment,
  saveBillingSettings,
  useBillingDetail,
  type BillingDetail,
  type PaymentMethod,
  type PlatformBill,
} from './billing-api';
import { platformErrorText, ReasonDialog } from './reason-dialog';

export const billStateText = {
  PAID: { label: 'Paid', variant: 'success' },
  LATE: { label: 'Late', variant: 'destructive' },
  PARTLY_PAID: { label: 'Partly paid', variant: 'warning' },
  DUE: { label: 'To pay', variant: 'warning' },
  CANCELLED: { label: 'Cancelled', variant: 'secondary' },
} as const;

type Doing =
  | { kind: 'settings' }
  | { kind: 'bill' }
  | { kind: 'pay'; bill: PlatformBill }
  | { kind: 'cancel'; bill: PlatformBill }
  | { kind: 'reverse'; paymentId: string; amount: number }
  | null;

/** One dealership's price, bills and payments. */
export function BillingSheet({
  organizationId,
  onClose,
  onChanged,
}: {
  organizationId: string | null;
  onClose: () => void;
  onChanged: () => void;
}) {
  const query = useBillingDetail(organizationId);
  const [doing, setDoing] = useState<Doing>(null);
  const [error, setError] = useState<string | null>(null);
  const start = (next: Doing) => {
    setError(null);
    setDoing(next);
  };
  const run = async (work: () => Promise<unknown>, done: string) => {
    setError(null);
    try {
      await work();
      toast.add({ type: 'success', title: done });
      setDoing(null);
      onChanged();
    } catch (failure) {
      setError(platformErrorText(failure, billingErrors));
    }
  };
  const data = query.data;
  return (
    <Sheet open={Boolean(organizationId)} onOpenChange={(open) => (open ? null : onClose())}>
      <SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-2xl">
        <SheetHeader className="border-b">
          <SheetTitle>{data?.name ?? 'Payments'}</SheetTitle>
          <SheetDescription>Price, bills and payments.</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4">
          {query.isError ? (
            <ErrorState
              title="This could not be loaded"
              onRetry={() => void query.refetch()}
              retrying={query.isFetching}
            />
          ) : !data ? (
            <Skeleton className="h-80" />
          ) : (
            <>
              <div className="rounded-xl border p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <p className="text-xl font-bold tabular-nums text-heading">
                      {data.price === null
                        ? 'No price set'
                        : `${formatCurrency(data.price)} ${data.cycle === 'YEARLY' ? 'a year' : 'a month'}`}
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {data.plan ? `Plan: ${data.plan}` : 'No plan'}
                      {data.special_price !== null ? ' · special price' : ''}
                      {data.trial_ends_on
                        ? ` · free trial until ${formatDate(data.trial_ends_on)}`
                        : ''}
                      {data.next_bill_on
                        ? ` · next bill for ${formatDate(data.next_bill_on)}`
                        : ' · bills are off'}
                    </p>
                    {data.note ? <p className="mt-2 text-sm">{data.note}</p> : null}
                  </div>
                  <Button size="sm" variant="outline" onClick={() => start({ kind: 'settings' })}>
                    <Settings2 className="size-4" /> Price and dates
                  </Button>
                </div>
              </div>
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-heading">Bills</h3>
                <Button size="sm" variant="outline" onClick={() => start({ kind: 'bill' })}>
                  <Plus className="size-4" /> Add a one-time bill
                </Button>
              </div>
              {data.bills.length ? (
                data.bills.map((bill) => <BillCard key={bill.id} bill={bill} onDo={start} />)
              ) : (
                <EmptyState
                  title="No bills yet"
                  description="Choose a first bill date in Price and dates. Bills then appear by themselves, 10 days before they are due."
                />
              )}
            </>
          )}
        </div>
      </SheetContent>
      {data && doing?.kind === 'settings' ? (
        <SettingsDialog data={data} error={error} onClose={() => start(null)} onSave={run} />
      ) : null}
      {data && doing?.kind === 'bill' ? (
        <BillDialog
          organizationId={data.organization_id}
          error={error}
          onClose={() => start(null)}
          onSave={run}
        />
      ) : null}
      {doing?.kind === 'pay' ? (
        <PaymentDialog bill={doing.bill} error={error} onClose={() => start(null)} onSave={run} />
      ) : null}
      <ReasonDialog
        open={doing?.kind === 'cancel' || doing?.kind === 'reverse'}
        onOpenChange={(open) => !open && start(null)}
        title={doing?.kind === 'reverse' ? 'Take this payment back' : 'Cancel this bill'}
        description={
          doing?.kind === 'reverse'
            ? `${formatCurrency(doing.amount)} is taken off the bill again. The entry stays, crossed out.`
            : 'The dealership no longer owes it. The bill stays in the list as cancelled.'
        }
        confirmLabel={doing?.kind === 'reverse' ? 'Take back' : 'Cancel bill'}
        destructive
        error={error}
        onConfirm={(reason) =>
          doing?.kind === 'reverse'
            ? run(() => reversePayment(doing.paymentId, reason), 'Payment taken back')
            : doing?.kind === 'cancel'
              ? run(() => cancelBill(doing.bill.id, reason), 'Bill cancelled')
              : undefined
        }
      />
    </Sheet>
  );
}

/** Used by the Super Admin with actions, and by the Business Owner to look. */
export function BillCard({
  bill,
  onDo,
}: {
  bill: PlatformBill;
  onDo?: (doing: NonNullable<Doing>) => void;
}) {
  const state = billStateText[bill.state];
  const left = bill.amount - bill.paid;
  return (
    <div className="rounded-xl border">
      <div className="flex flex-wrap items-start justify-between gap-3 p-4">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-heading">{bill.title}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {bill.period_start && bill.period_end
              ? `${formatDate(bill.period_start)} – ${formatDate(bill.period_end)} · `
              : ''}
            due {formatDate(bill.due_on)}
          </p>
          {bill.cancel_reason ? (
            <p className="mt-1 text-xs text-muted-foreground">{bill.cancel_reason}</p>
          ) : null}
        </div>
        <div className="text-right">
          <p className="text-sm font-semibold tabular-nums">{formatCurrency(bill.amount)}</p>
          <Badge variant={state.variant}>{state.label}</Badge>
          {bill.paid > 0 && left > 0 ? (
            <p className="mt-1 text-[11px] text-muted-foreground">{formatCurrency(left)} left</p>
          ) : null}
        </div>
      </div>
      {bill.payments.length ? (
        <ul className="divide-y border-t text-sm">
          {bill.payments.map((payment) => (
            <li key={payment.id} className="flex items-center justify-between gap-3 px-4 py-2">
              <div className={payment.reversed ? 'text-muted-foreground line-through' : ''}>
                {formatDate(payment.paid_on)} · {paymentMethods[payment.method]}
                <span className="block text-[11px] text-muted-foreground">
                  {[
                    payment.bill_number ? `Bill no. ${payment.bill_number}` : null,
                    payment.reference,
                    payment.recorded_by ? `by ${payment.recorded_by}` : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              </div>
              <div className="flex items-center gap-1">
                <span
                  className={
                    payment.reversed
                      ? 'tabular-nums text-muted-foreground line-through'
                      : 'font-medium tabular-nums text-emerald-700'
                  }
                >
                  {formatCurrency(payment.amount)}
                </span>
                {onDo && !payment.reversed ? (
                  <Button
                    size="icon"
                    variant="ghost"
                    className="size-7"
                    title="Take this payment back"
                    aria-label="Take this payment back"
                    onClick={() =>
                      onDo({ kind: 'reverse', paymentId: payment.id, amount: payment.amount })
                    }
                  >
                    <Undo2 className="size-3.5" />
                  </Button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {onDo && bill.state !== 'PAID' && bill.state !== 'CANCELLED' ? (
        <div className="flex gap-2 border-t p-3">
          <Button size="sm" onClick={() => onDo({ kind: 'pay', bill })}>
            Record payment
          </Button>
          {bill.paid === 0 ? (
            <Button size="sm" variant="ghost" onClick={() => onDo({ kind: 'cancel', bill })}>
              Cancel bill
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

type Save = (work: () => Promise<unknown>, done: string) => Promise<void>;
type DialogProps = { error: string | null; onClose: () => void; onSave: Save };

function Field({
  label,
  htmlFor,
  hint,
  children,
}: {
  label: string;
  htmlFor?: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="grid content-start gap-1.5">
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
      {hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}
    </div>
  );
}

function SettingsDialog({ data, error, onClose, onSave }: DialogProps & { data: BillingDetail }) {
  const [cycle, setCycle] = useState(data.cycle);
  const [special, setSpecial] = useState(data.special_price?.toString() ?? '');
  const [trial, setTrial] = useState(data.trial_ends_on ?? '');
  const [next, setNext] = useState(data.next_bill_on ?? '');
  const [note, setNote] = useState(data.note ?? '');
  const [reason, setReason] = useState('');
  const [pending, setPending] = useState(false);
  const planPrice = cycle === 'YEARLY' ? data.plan_yearly : data.plan_monthly;
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Price and dates"
      description={data.name}
      pending={pending}
      error={error}
      submitDisabled={reason.trim().length < 5}
      onSubmit={async (event) => {
        event.preventDefault();
        setPending(true);
        await onSave(
          () =>
            saveBillingSettings({
              organizationId: data.organization_id,
              cycle,
              specialPrice: special === '' ? null : Number(special),
              trialEndsOn: trial || null,
              nextBillOn: next || null,
              note,
              version: data.version,
              reason: reason.trim(),
            }),
          'Price and dates saved',
        );
        setPending(false);
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Pays">
          <Select value={cycle} onValueChange={(value) => setCycle(value as typeof cycle)}>
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="MONTHLY">Every month</SelectItem>
              <SelectItem value="YEARLY">Every year</SelectItem>
            </SelectContent>
          </Select>
        </Field>
        <Field
          label="Special price (₹)"
          htmlFor="billing-special"
          hint={
            planPrice === null
              ? 'The plan has no price, so type one here.'
              : `Empty means the plan's price, ${formatCurrency(planPrice)}.`
          }
        >
          <Input
            id="billing-special"
            type="number"
            min={0}
            step="0.01"
            value={special}
            onChange={(event) => setSpecial(event.target.value)}
          />
        </Field>
        <Field label="Free trial until" hint="Leave empty for no trial.">
          <DatePickerInput
            id="billing-trial"
            value={trial}
            placeholder="No trial"
            onChange={(value) => {
              setTrial(value);
              // The first bill starts the day after the trial.
              if (value && (!next || next <= value)) setNext(nextDay(value));
            }}
          />
        </Field>
        <Field label="Next bill from" hint="It is also the due date. Empty means no bills.">
          <DatePickerInput
            id="billing-next"
            value={next}
            placeholder="No bills"
            onChange={setNext}
          />
        </Field>
      </div>
      <Field label="Note for you (optional)" htmlFor="billing-note">
        <Textarea
          id="billing-note"
          rows={2}
          maxLength={500}
          value={note}
          onChange={(event) => setNote(event.target.value)}
        />
      </Field>
      <Field label="Why are you changing it?" htmlFor="billing-reason">
        <Input
          id="billing-reason"
          maxLength={300}
          value={reason}
          placeholder="For example: agreed price for the first year"
          onChange={(event) => setReason(event.target.value)}
        />
      </Field>
    </FormDialog>
  );
}

function nextDay(day: string) {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

function BillDialog({
  organizationId,
  error,
  onClose,
  onSave,
}: DialogProps & { organizationId: string }) {
  const [title, setTitle] = useState('');
  const [amount, setAmount] = useState('');
  const [dueOn, setDueOn] = useState(istToday());
  const [requestId] = useState(() => crypto.randomUUID());
  const [pending, setPending] = useState(false);
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      size="md"
      title="Add a one-time bill"
      description="For example a setup fee or training. Plan bills come by themselves."
      submitLabel="Add bill"
      pending={pending}
      error={error}
      submitDisabled={title.trim().length < 2 || !(Number(amount) > 0) || !dueOn}
      onSubmit={async (event) => {
        event.preventDefault();
        setPending(true);
        await onSave(
          () => addBill({ organizationId, title, amount: Number(amount), dueOn, requestId }),
          'Bill added',
        );
        setPending(false);
      }}
    >
      <Field label="What for" htmlFor="bill-title">
        <Input
          id="bill-title"
          maxLength={160}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Amount (₹)" htmlFor="bill-amount">
          <Input
            id="bill-amount"
            type="number"
            min={1}
            step="0.01"
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
          />
        </Field>
        <Field label="Due on">
          <DatePickerInput id="bill-due" value={dueOn} onChange={setDueOn} />
        </Field>
      </div>
    </FormDialog>
  );
}

function PaymentDialog({ bill, error, onClose, onSave }: DialogProps & { bill: PlatformBill }) {
  const left = bill.amount - bill.paid;
  const [amount, setAmount] = useState(String(left));
  const [paidOn, setPaidOn] = useState(istToday());
  const [method, setMethod] = useState<PaymentMethod>('BANK');
  const [reference, setReference] = useState('');
  const [billNumber, setBillNumber] = useState('');
  const [requestId] = useState(() => crypto.randomUUID());
  const [pending, setPending] = useState(false);
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Record a payment"
      description={`${bill.title} · ${formatCurrency(left)} left to pay`}
      submitLabel="Save payment"
      pending={pending}
      error={error}
      submitDisabled={!(Number(amount) > 0) || !paidOn}
      onSubmit={async (event) => {
        event.preventDefault();
        setPending(true);
        await onSave(
          () =>
            recordPayment({
              billId: bill.id,
              amount: Number(amount),
              paidOn,
              method,
              reference,
              billNumber,
              requestId,
            }),
          'Payment saved',
        );
        setPending(false);
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Amount received (₹)" htmlFor="pay-amount">
          <Input
            id="pay-amount"
            type="number"
            min={0.01}
            max={left}
            step="0.01"
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
          />
        </Field>
        <Field label="Received on">
          <DatePickerInput id="pay-date" value={paidOn} max={istToday()} onChange={setPaidOn} />
        </Field>
        <Field label="How">
          <Select value={method} onValueChange={(value) => setMethod(value as PaymentMethod)}>
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(paymentMethods).map(([value, label]) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field label="Your bill number (optional)" htmlFor="pay-bill-number">
          <Input
            id="pay-bill-number"
            maxLength={60}
            value={billNumber}
            onChange={(event) => setBillNumber(event.target.value)}
          />
        </Field>
      </div>
      <Field
        label="Reference (optional)"
        htmlFor="pay-reference"
        hint="A UTR or cheque number. Never a card or account number."
      >
        <Input
          id="pay-reference"
          maxLength={120}
          value={reference}
          onChange={(event) => setReference(event.target.value)}
        />
      </Field>
    </FormDialog>
  );
}
