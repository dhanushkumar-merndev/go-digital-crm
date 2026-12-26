'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { StatusBadge } from '@/components/shared/status-badge';
import { FinanceStatusCard } from '@/features/finance/finance-status-card';
import { InsuranceStatusCard } from '@/features/insurance/insurance-status-card';
import { AccessoriesStatusCard } from '@/features/accessories/accessories-status-card';
import { DeliveryStatusCard } from '@/features/delivery/delivery-status-card';
import { ExchangeStatusCard } from '@/features/exchange/exchange-status-card';
import { RtoStatusCard } from '@/features/rto/rto-status-card';
import { Alert, AlertDescription } from '@/components/ui/alert';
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
import { Separator } from '@/components/ui/separator';
import { PendingApprovalNotice } from '@/features/approvals/pending-approval-notice';
import { RecordCustomFields } from '@/features/custom-fields/record-custom-fields';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { useWorkspaceSession } from '@/components/providers/workspace-session-provider';
import { formatCurrency } from '@/lib/format';
import {
  BookingPaymentError,
  bookingPaymentModes,
  fetchBookingPayments,
  recordBookingPayment,
  voidBookingPayment,
  type BookingPaymentMode,
} from './booking-payments-api';
import {
  PaymentReferenceLink,
  PaymentReferencePicker,
  uploadPaymentReference,
} from './booking-payment-reference';

const modeLabel: Record<BookingPaymentMode, string> = {
  CASH: 'Cash',
  UPI: 'UPI',
  CARD: 'Card',
  BANK_TRANSFER: 'Bank transfer',
  CHEQUE: 'Cheque',
  FINANCE_DISBURSEMENT: 'Finance disbursement',
  OTHER: 'Other',
  EXCHANGE: 'Old car (exchange)',
};

const errorText: Record<string, string> = {
  PAYMENT_EXCEEDS_BALANCE: 'This amount is more than the balance due.',
  BOOKING_CANCELLED: 'Payments cannot be added to a cancelled booking.',
  INVALID_BOOKING_PAYMENT: 'Check the amount, mode and received date.',
  BOOKING_MANAGE_PERMISSION_REQUIRED: 'You do not have permission to record payments.',
  BOOKING_SCOPE_DENIED: 'This booking is outside your scope.',
  IDEMPOTENCY_KEY_REUSED: 'This payment changed while saving. Try again.',
  PAYMENT_REFERENCE_FILE_INVALID: 'The reference photo could not be attached. Pick it again.',
  EXCHANGE_CREDIT_FROM_EXCHANGE_DESK:
    'The old car’s credit is posted and reversed only by the Exchange desk.',
  PAYMENT_REFERENCE_UPLOAD_FAILED:
    'The reference photo could not be uploaded. Check your connection, or remove it and save without it.',
};

function message(error: unknown) {
  const code = error instanceof BookingPaymentError ? error.code : '';
  return errorText[code] ?? 'The payment could not be saved. Try again.';
}

function localDateTimeNow() {
  const now = new Date();
  now.setMinutes(now.getMinutes() - now.getTimezoneOffset());
  const iso = now.toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 16) };
}

export function BookingPaymentsSheet({
  bookingId,
  bookingNumber,
  canManage,
  open,
  onOpenChange,
  onChanged,
}: {
  bookingId: string;
  bookingNumber: string;
  canManage: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The workspace's scoped refresh, so the bookings list shows the new balance. */
  onChanged?: () => void;
}) {
  const queryClient = useQueryClient();
  const queryKey = ['booking-payments', bookingId];
  const ledger = useQuery({
    queryKey,
    queryFn: ({ signal }) => fetchBookingPayments(bookingId, signal),
    enabled: open,
  });
  const [amount, setAmount] = useState('');
  const [mode, setMode] = useState<BookingPaymentMode>('UPI');
  const [reference, setReference] = useState('');
  const [receivedDate, setReceivedDate] = useState(() => localDateTimeNow().date);
  const [receivedTime, setReceivedTime] = useState(() => localDateTimeNow().time);
  const [notes, setNotes] = useState('');
  const session = useWorkspaceSession();
  const [referenceFile, setReferenceFile] = useState<File | null>(null);
  // The uploaded copy of referenceFile, so a retried save does not upload it twice.
  const uploadedReference = useRef<{ file: File; id: string } | null>(null);
  const [voiding, setVoiding] = useState<string | null>(null);
  const [voidReason, setVoidReason] = useState('');
  const requestId = useRef<string | null>(null);

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey });
    onChanged?.();
  };
  const record = useMutation({
    mutationFn: async () => {
      requestId.current ??= globalThis.crypto.randomUUID();
      let referenceFileId: string | null = null;
      if (referenceFile) {
        if (uploadedReference.current?.file !== referenceFile) {
          if (!session?.organizationId)
            throw new BookingPaymentError('PAYMENT_REFERENCE_UPLOAD_FAILED');
          const id = await uploadPaymentReference({
            organizationId: session.organizationId,
            bookingId,
            file: referenceFile,
          }).catch(() => {
            throw new BookingPaymentError('PAYMENT_REFERENCE_UPLOAD_FAILED');
          });
          uploadedReference.current = { file: referenceFile, id };
        }
        referenceFileId = uploadedReference.current.id;
      }
      return recordBookingPayment({
        bookingId,
        amount: Number(amount),
        mode,
        reference: reference.trim(),
        receivedAt: new Date(`${receivedDate}T${receivedTime || '00:00'}`).toISOString(),
        notes: notes.trim(),
        requestId: requestId.current,
        referenceFileId,
      });
    },
    onSuccess: () => {
      requestId.current = null;
      const now = localDateTimeNow();
      setAmount('');
      setReference('');
      setReferenceFile(null);
      uploadedReference.current = null;
      setNotes('');
      setReceivedDate(now.date);
      setReceivedTime(now.time);
      refresh();
    },
  });
  const voidPayment = useMutation({
    mutationFn: (paymentId: string) => voidBookingPayment({ paymentId, reason: voidReason.trim() }),
    onSuccess: () => {
      setVoiding(null);
      setVoidReason('');
      refresh();
    },
  });

  const edit = () => {
    requestId.current = null;
  };
  const data = ledger.data;
  const amountValue = Number(amount);
  const amountValid = amountValue > 0 && (!data || amountValue <= data.balance);
  const receivedTimestampValid = Boolean(
    receivedDate && !Number.isNaN(Date.parse(`${receivedDate}T${receivedTime || '00:00'}`)),
  );

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="flex h-full w-full flex-col gap-0 p-0 sm:max-w-lg">
        <SheetHeader className="shrink-0 border-b border-slate-100 px-6 py-4 pr-12">
          <div className="flex flex-wrap items-center gap-2">
            <SheetTitle className="text-base text-heading">Payments · {bookingNumber}</SheetTitle>
            {data ? <StatusBadge value={data.status} /> : null}
          </div>
          <SheetDescription className="text-xs leading-relaxed">
            Money received against this booking. Payments are never edited; a mistake is voided with
            a reason.
          </SheetDescription>
        </SheetHeader>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-6 py-5">
          {ledger.isPending && <Skeleton className="h-20 w-full rounded-xl" />}
          {ledger.isError && (
            <Alert variant="destructive">
              <AlertDescription className="flex items-center justify-between gap-3">
                {message(ledger.error)}
                <Button size="sm" variant="outline" onClick={() => void ledger.refetch()}>
                  Retry
                </Button>
              </AlertDescription>
            </Alert>
          )}
          {data && (
            <div className="grid grid-cols-3 gap-4 rounded-xl border border-slate-200 bg-slate-50/70 p-4 text-sm">
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">Payable</p>
                <p className="mt-1 truncate font-semibold tabular-nums text-slate-900">
                  {formatCurrency(data.payable)}
                </p>
              </div>
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">Paid</p>
                <p className="mt-1 truncate font-semibold tabular-nums text-emerald-700">
                  {formatCurrency(data.paid)}
                </p>
              </div>
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">Balance</p>
                <p className="mt-1 truncate font-semibold tabular-nums text-slate-900">
                  {formatCurrency(data.balance)}
                </p>
              </div>
            </div>
          )}

          <PendingApprovalNotice resourceType="booking" recordId={bookingId} />
          <FinanceStatusCard bookingId={bookingId} />
          <InsuranceStatusCard bookingId={bookingId} />
          <RtoStatusCard bookingId={bookingId} />
          <ExchangeStatusCard bookingId={bookingId} />
          <AccessoriesStatusCard bookingId={bookingId} />
          <DeliveryStatusCard bookingId={bookingId} />
          <RecordCustomFields type="BOOKING" recordId={bookingId} />

          {canManage && data && data.balance > 0 && (
            <form
              className="space-y-4 rounded-xl border border-slate-200 bg-white p-4"
              onSubmit={(event) => {
                event.preventDefault();
                record.mutate();
              }}
            >
              <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                Record payment
              </p>
              <div className="grid gap-3.5 sm:grid-cols-2">
                <div className="grid gap-1.5">
                  <Label htmlFor="payment-amount">Amount (₹)</Label>
                  <Input
                    id="payment-amount"
                    type="number"
                    inputMode="decimal"
                    min="1"
                    step="0.01"
                    max={data.balance}
                    placeholder="e.g. 50000"
                    required
                    value={amount}
                    onChange={(event) => {
                      edit();
                      setAmount(event.target.value);
                    }}
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="payment-mode">Mode</Label>
                  <Select
                    value={mode}
                    onValueChange={(value) => {
                      edit();
                      setMode(value as BookingPaymentMode);
                    }}
                  >
                    <SelectTrigger id="payment-mode" className="w-full bg-white">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {bookingPaymentModes.map((value) => (
                        <SelectItem key={value} value={value}>
                          {modeLabel[value]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid gap-1.5 sm:col-span-2">
                  <Label htmlFor="payment-reference">Reference (UTR, cheque no.)</Label>
                  <Input
                    id="payment-reference"
                    maxLength={120}
                    placeholder="Optional"
                    value={reference}
                    onChange={(event) => {
                      edit();
                      setReference(event.target.value);
                    }}
                  />
                </div>
                <PaymentReferencePicker
                  file={referenceFile}
                  onChange={(file) => {
                    edit();
                    setReferenceFile(file);
                  }}
                />
                <div className="grid gap-1.5">
                  <Label htmlFor="payment-received-date">Received date</Label>
                  <DatePickerInput
                    id="payment-received-date"
                    aria-label="Received date"
                    value={receivedDate}
                    max={istToday()}
                    clearable={false}
                    onChange={(next) => {
                      edit();
                      setReceivedDate(next);
                    }}
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="payment-received-time">Received time</Label>
                  <Input
                    id="payment-received-time"
                    type="time"
                    value={receivedTime}
                    onChange={(event) => {
                      edit();
                      setReceivedTime(event.target.value);
                    }}
                  />
                </div>
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="payment-notes">Notes (optional)</Label>
                <Textarea
                  id="payment-notes"
                  rows={2}
                  maxLength={500}
                  placeholder="Remarks about this payment"
                  value={notes}
                  onChange={(event) => {
                    edit();
                    setNotes(event.target.value);
                  }}
                />
              </div>
              {record.isError && (
                <Alert variant="destructive">
                  <AlertDescription>{message(record.error)}</AlertDescription>
                </Alert>
              )}
              <div className="flex justify-end pt-1">
                <Button
                  type="submit"
                  className="w-full sm:w-auto"
                  disabled={record.isPending || !amountValid || !receivedTimestampValid}
                >
                  {record.isPending ? 'Saving…' : 'Record payment'}
                </Button>
              </div>
            </form>
          )}

          <Separator />

          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                Payment history
              </p>
              {data ? (
                <span className="text-xs text-muted-foreground">
                  {data.payments.length} {data.payments.length === 1 ? 'entry' : 'entries'}
                </span>
              ) : null}
            </div>

            {data && data.payments.length === 0 && (
              <div className="rounded-xl border border-dashed border-slate-200 p-6 text-center">
                <p className="text-sm text-muted-foreground">No payments recorded yet.</p>
              </div>
            )}

            {data && data.payments.length > 0 && (
              <div className="overflow-x-auto rounded-xl border border-slate-200">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Received</TableHead>
                      <TableHead>Mode</TableHead>
                      <TableHead className="text-right">Amount</TableHead>
                      {canManage && <TableHead />}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.payments.map((payment) => (
                      <TableRow key={payment.id} className={payment.voided ? 'opacity-60' : ''}>
                        <TableCell>
                          <div className="text-sm">
                            {new Intl.DateTimeFormat('en-IN', {
                              dateStyle: 'medium',
                              timeStyle: 'short',
                            }).format(new Date(payment.received_at))}
                          </div>
                          <div className="text-xs text-muted-foreground">
                            {payment.received_by_name}
                            {payment.reference ? ` · ${payment.reference}` : ''}
                            {payment.reference_file_id ? (
                              <PaymentReferenceLink fileId={payment.reference_file_id} />
                            ) : null}
                          </div>
                          {payment.voided && (
                            <div className="text-xs text-destructive">
                              Voided: {payment.deletion_reason}
                            </div>
                          )}
                        </TableCell>
                        <TableCell className="text-sm">{modeLabel[payment.payment_mode]}</TableCell>
                        <TableCell
                          className={`text-right tabular-nums ${payment.voided ? 'line-through' : 'font-medium'}`}
                        >
                          {formatCurrency(payment.amount)}
                        </TableCell>
                        {canManage && (
                          <TableCell className="text-right">
                            {!payment.voided && payment.payment_mode !== 'EXCHANGE' && (
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => {
                                  setVoiding(payment.id);
                                  setVoidReason('');
                                }}
                              >
                                Void
                              </Button>
                            )}
                          </TableCell>
                        )}
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </div>

          {voiding && (
            <form
              className="space-y-3 rounded-xl border border-rose-200 bg-rose-50/40 p-4"
              onSubmit={(event) => {
                event.preventDefault();
                voidPayment.mutate(voiding);
              }}
            >
              <Label htmlFor="void-reason">Why is this payment being voided?</Label>
              <Textarea
                id="void-reason"
                rows={2}
                maxLength={500}
                required
                placeholder="Reason for voiding this payment"
                value={voidReason}
                onChange={(event) => setVoidReason(event.target.value)}
              />
              {voidPayment.isError && (
                <Alert variant="destructive">
                  <AlertDescription>{message(voidPayment.error)}</AlertDescription>
                </Alert>
              )}
              <div className="flex gap-2">
                <Button
                  type="submit"
                  variant="destructive"
                  size="sm"
                  disabled={voidPayment.isPending || !voidReason.trim()}
                >
                  {voidPayment.isPending ? 'Voiding…' : 'Void payment'}
                </Button>
                <Button type="button" size="sm" variant="outline" onClick={() => setVoiding(null)}>
                  Cancel
                </Button>
              </div>
            </form>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
