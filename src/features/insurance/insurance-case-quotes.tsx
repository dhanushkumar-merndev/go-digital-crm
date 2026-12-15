'use client';

import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, Eye, MoreHorizontal, Plus, Send, Star } from 'lucide-react';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { DatePickerInput } from '@/components/ui/date-picker-input';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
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
import { cn } from '@/lib/utils';
import {
  chooseInsuranceQuote,
  fetchInsuranceInsurers,
  insuredStatuses,
  quoteTotal,
  rupees,
  saveInsuranceQuote,
  updateInsuranceCovers,
  type InsuranceCaseDetail,
  type InsuranceCaseStatus,
  type InsuranceQuote,
  type QuoteInput,
} from './insurance-api';
import {
  InsuranceMessageDialog,
  openInsuranceFile,
  useInsuranceDocumentUpload,
} from './insurance-case-documents';
import {
  SectionCard,
  dateOnly,
  dateTime,
  inputValue,
  numberOrNull,
  todayIso,
  useInsuranceAction,
} from './insurance-case-shared';

/** While the customer has not paid for a proposal, quotes can be added, edited and chosen. */
const quotingStatuses: readonly InsuranceCaseStatus[] = [
  'QUOTE_PENDING',
  'QUOTE_SHARED',
  'CUSTOMER_ACCEPTED',
];

export function InsuranceCaseQuotes({
  detail,
  editable,
}: {
  detail: InsuranceCaseDetail;
  editable: boolean;
}) {
  const [editing, setEditing] = useState<InsuranceQuote | 'new' | null>(null);
  const [withdrawing, setWithdrawing] = useState<InsuranceQuote | null>(null);
  const [sharing, setSharing] = useState(false);
  const choose = useInsuranceAction(chooseInsuranceQuote, 'Quote chosen — covers copied from it');
  const withdraw = useInsuranceAction(saveInsuranceQuote, 'Quote withdrawn', () =>
    setWithdrawing(null),
  );

  const canQuote =
    editable &&
    !detail.own_policy &&
    !insuredStatuses.includes(detail.status) &&
    quotingStatuses.includes(detail.status);
  // Why "Add quote" is not offered, in words.
  const lockedReason = insuredStatuses.includes(detail.status)
    ? 'The policy is issued, so quotes are locked. Correct the policy figures on the Policy tab.'
    : detail.status === 'PROPOSAL_SUBMITTED'
      ? 'The proposal is with the insurer, so quotes are locked.'
      : detail.status === 'CANCELLED'
        ? 'The case is cancelled. The Insurance Manager can reopen it.'
        : !editable
          ? detail.permissions.can_take
            ? 'Take the case to add quotes.'
            : `Only ${detail.assigned_user_name ?? 'the case owner'} or the Insurance Manager can add quotes.`
          : null;
  const addonNames = new Map(
    detail.cover_options
      .filter((option) => option.kind === 'ADDON')
      .map((option) => [option.code, option.name]),
  );
  const live = detail.quotes.filter((quote) => quote.status !== 'WITHDRAWN' && !quote.expired);
  const cheapest = live.length > 1 ? Math.min(...live.map((quote) => quote.total_premium)) : null;
  const shareable = detail.quotes.filter((quote) => quote.status === 'ACTIVE' && !quote.expired);
  const rows = [...detail.quotes].sort((a, b) => {
    const aOut = a.status === 'WITHDRAWN' ? 1 : 0;
    const bOut = b.status === 'WITHDRAWN' ? 1 : 0;
    return aOut - bOut || a.total_premium - b.total_premium;
  });

  if (detail.own_policy) {
    return (
      <p className="rounded-md border border-dashed p-8 text-center text-sm text-muted-foreground">
        The customer brings their own policy, so no dealer quotes are needed. Switch the case back
        to dealer quotes to add one.
      </p>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          Get quotes from more than one insurer so the customer can compare.
          {detail.quoted_premium !== null
            ? ` Quoted on the booking: ${rupees(detail.quoted_premium)}.`
            : ''}
        </p>
        {canQuote ? (
          <div className="flex gap-2">
            {shareable.length > 0 ? (
              <Button variant="outline" size="sm" onClick={() => setSharing(true)}>
                <Send className="size-3.5" />
                Share quotes
              </Button>
            ) : null}
            <Button size="sm" onClick={() => setEditing('new')}>
              <Plus className="size-3.5" />
              Add quote
            </Button>
          </div>
        ) : null}
      </div>
      {!canQuote && lockedReason ? (
        <p className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-muted-foreground">
          {lockedReason}
        </p>
      ) : null}

      {detail.quotes.length === 0 ? (
        <p className="rounded-md border border-dashed p-8 text-center text-sm text-muted-foreground">
          No quotes yet — add the first one from an insurer.
        </p>
      ) : (
        <div className="overflow-hidden rounded-xl border border-slate-200/90">
          <p className="border-b bg-slate-50/70 px-4 py-2 text-xs font-semibold text-heading">
            Quotes side by side
          </p>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Insurer</TableHead>
                  <TableHead>IDV</TableHead>
                  <TableHead>Premium split</TableHead>
                  <TableHead>Add-ons</TableHead>
                  <TableHead>Total</TableHead>
                  <TableHead className="w-40" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((quote) => {
                  const withdrawn = quote.status === 'WITHDRAWN';
                  const lowest =
                    cheapest !== null &&
                    !withdrawn &&
                    !quote.expired &&
                    quote.total_premium === cheapest;
                  const canChoose =
                    canQuote && quote.status === 'ACTIVE' && !quote.expired && !quote.chosen;
                  return (
                    <TableRow
                      key={quote.id}
                      className={cn(
                        quote.chosen && 'bg-emerald-50/50',
                        withdrawn && 'text-muted-foreground',
                      )}
                    >
                      <TableCell className="font-medium text-heading">
                        <span className={cn(withdrawn && 'text-muted-foreground line-through')}>
                          {quote.insurer_name}
                        </span>
                        {lowest ? (
                          <span className="ml-1.5 text-[11px] font-normal text-emerald-700">
                            lowest
                          </span>
                        ) : null}
                        {quote.quote_reference ? (
                          <p className="text-[11px] font-normal text-muted-foreground">
                            Ref. {quote.quote_reference}
                          </p>
                        ) : null}
                      </TableCell>
                      <TableCell className="tabular-nums">{rupees(quote.idv)}</TableCell>
                      <TableCell className="whitespace-nowrap text-xs tabular-nums">
                        <span className="block">OD {rupees(quote.od_premium)}</span>
                        <span className="block text-muted-foreground">
                          TP {rupees(quote.tp_premium)} · PA {rupees(quote.pa_premium)}
                        </span>
                        {quote.ncb_percent || quote.discount_amount ? (
                          <span className="block text-muted-foreground">
                            {quote.ncb_percent ? `NCB ${quote.ncb_percent}%` : ''}
                            {quote.ncb_percent && quote.discount_amount ? ' · ' : ''}
                            {quote.discount_amount ? `− ${rupees(quote.discount_amount)}` : ''}
                          </span>
                        ) : null}
                      </TableCell>
                      <TableCell className="max-w-40">
                        {quote.addons.length ? (
                          <>
                            <span className="tabular-nums">{rupees(quote.addon_premium)}</span>
                            <p className="truncate text-[11px] text-muted-foreground">
                              {quote.addons
                                .map((addon) => addonNames.get(addon.code) ?? addon.code)
                                .join(', ')}
                            </p>
                          </>
                        ) : (
                          '—'
                        )}
                      </TableCell>
                      <TableCell className="whitespace-nowrap">
                        <span
                          className={cn(
                            'block font-semibold tabular-nums text-heading',
                            lowest && 'text-emerald-700',
                          )}
                        >
                          {rupees(quote.total_premium)}
                        </span>
                        <span className="block text-[11px] tabular-nums text-muted-foreground">
                          incl. GST {rupees(quote.gst_amount)}
                        </span>
                        <span className="block text-[11px] text-muted-foreground">
                          {quote.valid_until ? `valid till ${dateOnly(quote.valid_until)}` : ''}
                        </span>
                        {quote.expired && !withdrawn ? (
                          <Badge
                            variant="destructive"
                            className="ml-1.5 rounded px-1.5 py-0 text-[10px]"
                          >
                            Expired
                          </Badge>
                        ) : null}
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center justify-end gap-1">
                          {quote.chosen ? (
                            <span className="inline-flex items-center gap-1 text-xs text-emerald-700">
                              <CheckCircle2 className="size-3.5" />
                              Chosen
                            </span>
                          ) : withdrawn ? (
                            <Badge variant="secondary" className="rounded px-2 py-0 text-[11px]">
                              Withdrawn
                            </Badge>
                          ) : canChoose ? (
                            <Button
                              variant="outline"
                              size="sm"
                              className="h-7 text-xs"
                              disabled={choose.isPending}
                              onClick={() =>
                                choose.mutate({
                                  caseId: detail.id,
                                  version: detail.version,
                                  quoteId: quote.id,
                                })
                              }
                            >
                              <Star className="size-3.5" />
                              Customer chose this
                            </Button>
                          ) : null}
                          {canQuote && quote.status === 'ACTIVE' ? (
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className="size-7"
                                  aria-label={`Actions for the ${quote.insurer_name} quote`}
                                >
                                  <MoreHorizontal className="size-4" />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                <DropdownMenuItem onClick={() => setEditing(quote)}>
                                  Edit quote…
                                </DropdownMenuItem>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem onClick={() => setWithdrawing(quote)}>
                                  Withdraw…
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          ) : null}
                        </div>
                        {quote.shared_at ? (
                          <p className="mt-0.5 text-right text-[11px] text-muted-foreground">
                            shared {dateTime(quote.shared_at)}
                          </p>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        </div>
      )}

      {editing ? (
        <QuoteDialog
          detail={detail}
          quote={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
        />
      ) : null}
      {withdrawing ? (
        <FormDialog
          open
          onOpenChange={(value) => !value && setWithdrawing(null)}
          title={`Withdraw the ${withdrawing.insurer_name} quote`}
          description="It stays on the case, crossed out, and can no longer be chosen."
          size="md"
          destructive
          submitLabel="Withdraw quote"
          pending={withdraw.isPending}
          onSubmit={(event) => {
            event.preventDefault();
            withdraw.mutate({
              caseId: detail.id,
              quoteId: withdrawing.id,
              version: withdrawing.version,
              action: 'WITHDRAW',
            });
          }}
        >
          <p className="text-sm text-heading">
            Total {rupees(withdrawing.total_premium)}
            {withdrawing.valid_until ? `, valid till ${dateOnly(withdrawing.valid_until)}` : ''}.
          </p>
        </FormDialog>
      ) : null}
      <InsuranceMessageDialog
        caseId={detail.id}
        kind="QUOTES"
        open={sharing}
        onOpenChange={setSharing}
      />
    </div>
  );
}

function QuoteDialog({
  detail,
  quote,
  onClose,
}: {
  detail: InsuranceCaseDetail;
  quote: InsuranceQuote | null;
  onClose: () => void;
}) {
  const session = useWorkspaceSession();
  const insurers = useQuery({
    queryKey: ['insurance-insurers', ...workspaceQueryScope(session), false],
    queryFn: ({ signal }) => fetchInsuranceInsurers(false, signal),
  });
  const available = (insurers.data?.rows ?? []).filter(
    (row) => row.active && (!row.branch_ids || row.branch_ids.includes(detail.branch_id)),
  );
  const [insurerId, setInsurerId] = useState(quote?.insurer_id ?? '');
  const [reference, setReference] = useState(quote?.quote_reference ?? '');
  const [idv, setIdv] = useState(inputValue(quote?.idv ?? detail.premium.idv));
  const [od, setOd] = useState(inputValue(quote?.od_premium));
  const [tp, setTp] = useState(inputValue(quote?.tp_premium));
  const [pa, setPa] = useState(inputValue(quote?.pa_premium));
  const [addons, setAddons] = useState<Record<string, string>>(() =>
    Object.fromEntries((quote?.addons ?? []).map((addon) => [addon.code, String(addon.premium)])),
  );
  const [ncb, setNcb] = useState(inputValue(quote?.ncb_percent ?? detail.ncb.percent));
  const [discount, setDiscount] = useState(inputValue(quote?.discount_amount || null));
  const [gst, setGst] = useState(inputValue(quote?.gst_amount));
  const [validUntil, setValidUntil] = useState(quote?.valid_until?.slice(0, 10) ?? '');

  const insurer = available.find((row) => row.id === insurerId);
  const offered = insurer?.addons_offered ?? [];
  const addonOptions = detail.cover_options.filter(
    (option) =>
      option.kind === 'ADDON' &&
      (offered.length === 0 || offered.includes(option.code) || option.code in addons),
  );
  const payload: Omit<QuoteInput, 'insurer_id'> = {
    quote_reference: reference.trim() || null,
    idv: numberOrNull(idv),
    od_premium: numberOrNull(od) ?? 0,
    tp_premium: numberOrNull(tp) ?? 0,
    pa_premium: numberOrNull(pa) ?? 0,
    addons: Object.entries(addons).map(([code, premium]) => ({
      code,
      premium: numberOrNull(premium) ?? 0,
    })),
    ncb_percent: numberOrNull(ncb),
    discount_amount: numberOrNull(discount),
    gst_amount: numberOrNull(gst) ?? 0,
    valid_until: validUntil || null,
  };
  const total = quoteTotal(payload);
  const save = useInsuranceAction(
    saveInsuranceQuote,
    quote ? 'Quote updated' : 'Quote added',
    onClose,
  );
  const ready = Boolean(insurerId) && numberOrNull(tp) !== null && total > 0;

  const toggleAddon = (code: string, on: boolean) =>
    setAddons((current) => {
      const next = { ...current };
      if (on) next[code] = next[code] ?? '';
      else delete next[code];
      return next;
    });

  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title={quote ? `Edit the ${quote.insurer_name} quote` : 'Add a quote'}
      description="Copy the figures from the insurer's portal or quote PDF."
      size="lg"
      submitLabel={quote ? 'Save' : 'Add quote'}
      pending={save.isPending}
      submitDisabled={!ready}
      footerExtra={
        <span className="mr-auto text-sm text-heading">
          Total <span className="font-semibold tabular-nums">{rupees(total)}</span>
        </span>
      }
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          caseId: detail.id,
          quoteId: quote?.id ?? null,
          version: quote?.version ?? null,
          action: 'SAVE',
          quote: { ...payload, insurer_id: insurerId },
        });
      }}
    >
      <FormDialogSection title="Insurer" columns={2}>
        <FormDialogField label="Insurer" required>
          <Select value={insurerId} onValueChange={(value) => setInsurerId(String(value))}>
            <SelectTrigger className="w-full" aria-label="Insurer">
              <SelectValue placeholder={insurers.isPending ? 'Loading…' : 'Pick an insurer'} />
            </SelectTrigger>
            <SelectContent>
              {quote?.insurer_id && !available.some((row) => row.id === quote.insurer_id) ? (
                <SelectItem value={quote.insurer_id}>{quote.insurer_name}</SelectItem>
              ) : null}
              {available.map((row) => (
                <SelectItem key={row.id} value={row.id}>
                  {row.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Quote reference" optional>
          <Input
            value={reference}
            maxLength={80}
            onChange={(event) => setReference(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="IDV ₹" optional hint="Insured declared value of the car">
          <Input inputMode="decimal" value={idv} onChange={(event) => setIdv(event.target.value)} />
        </FormDialogField>
        <FormDialogField label="Valid until" optional>
          <DatePickerInput
            value={validUntil}
            min={todayIso()}
            onChange={setValidUntil}
            aria-label="Valid until"
          />
        </FormDialogField>
      </FormDialogSection>
      <FormDialogSection title="Premium" columns={2}>
        <FormDialogField label="Own damage (OD) ₹">
          <Input inputMode="decimal" value={od} onChange={(event) => setOd(event.target.value)} />
        </FormDialogField>
        <FormDialogField label="Third party (TP) ₹" required>
          <Input inputMode="decimal" value={tp} onChange={(event) => setTp(event.target.value)} />
        </FormDialogField>
        <FormDialogField label="Personal accident (PA) ₹" optional>
          <Input inputMode="decimal" value={pa} onChange={(event) => setPa(event.target.value)} />
        </FormDialogField>
        <FormDialogField label="NCB %" optional hint="No-claim bonus, 0–65">
          <Input inputMode="decimal" value={ncb} onChange={(event) => setNcb(event.target.value)} />
        </FormDialogField>
        <FormDialogField label="Discount ₹" optional>
          <Input
            inputMode="decimal"
            value={discount}
            onChange={(event) => setDiscount(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="GST ₹">
          <Input inputMode="decimal" value={gst} onChange={(event) => setGst(event.target.value)} />
        </FormDialogField>
      </FormDialogSection>
      <FormDialogSection
        title="Add-ons"
        description={
          offered.length
            ? `Only the add-ons ${insurer?.name ?? 'this insurer'} sells are shown.`
            : undefined
        }
        columns={1}
      >
        {addonOptions.length === 0 ? (
          <p className="text-xs text-muted-foreground">No add-ons for this insurer.</p>
        ) : (
          <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200/80 bg-white">
            {addonOptions.map((option) => {
              const on = option.code in addons;
              return (
                <li key={option.code} className="flex items-center gap-3 px-3 py-2">
                  <Checkbox
                    checked={on}
                    aria-label={option.name}
                    onCheckedChange={(next) => toggleAddon(option.code, next === true)}
                  />
                  <span className="min-w-0 flex-1 text-sm text-heading">{option.name}</span>
                  <Input
                    inputMode="decimal"
                    className="w-32"
                    placeholder="Premium ₹"
                    aria-label={`${option.name} premium`}
                    disabled={!on}
                    value={addons[option.code] ?? ''}
                    onChange={(event) =>
                      setAddons((current) => ({ ...current, [option.code]: event.target.value }))
                    }
                  />
                </li>
              );
            })}
          </ul>
        )}
      </FormDialogSection>
    </FormDialog>
  );
}

/** A stored timestamp as the local date a date picker shows. */
function localDate(value: string | null) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 10);
}

/** A picked date as the start of that local day, so it is never in the future. */
function dayStartIso(value: string) {
  return value ? new Date(`${value}T00:00:00`).toISOString() : null;
}

export function InsuranceCaseCovers({
  detail,
  editable,
}: {
  detail: InsuranceCaseDetail;
  editable: boolean;
}) {
  const locked =
    !editable || insuredStatuses.includes(detail.status) || detail.status === 'CANCELLED';
  const sections = detail.cover_options.filter((option) => option.kind === 'SECTION');
  const addonOptions = detail.cover_options.filter((option) => option.kind === 'ADDON');
  const mandatory = detail.cover_options
    .filter((option) => option.mandatory)
    .map((option) => option.code);
  const initialCovers = () => [...new Set([...detail.covers, ...mandatory])].sort();
  const [covers, setCovers] = useState<string[]>(initialCovers);
  const [formAt, setFormAt] = useState(localDate(detail.option_form.at));
  const [cisAt, setCisAt] = useState(localDate(detail.option_form.cis_given_at));
  const [file, setFile] = useState<File | null>(null);
  const [fileKey, setFileKey] = useState(0);
  // A chosen quote or someone else's save changes the case: start again from what it now holds.
  const [seenVersion, setSeenVersion] = useState(detail.version);
  if (seenVersion !== detail.version) {
    setSeenVersion(detail.version);
    setCovers(initialCovers());
    setFormAt(localDate(detail.option_form.at));
    setCisAt(localDate(detail.option_form.cis_given_at));
  }
  const upload = useInsuranceDocumentUpload({
    organizationId: detail.organization_id,
    caseId: detail.id,
    branchId: detail.branch_id,
  });
  const save = useInsuranceAction(updateInsuranceCovers, 'Covers and Option Form saved', () => {
    setFile(null);
    setFileKey((key) => key + 1);
  });

  const dirty =
    covers.join(',') !== initialCovers().join(',') ||
    formAt !== localDate(detail.option_form.at) ||
    cisAt !== localDate(detail.option_form.cis_given_at) ||
    file !== null;
  const pending = upload.isPending || save.isPending;

  const toggle = (code: string, on: boolean) =>
    setCovers((current) =>
      on ? [...new Set([...current, code])].sort() : current.filter((item) => item !== code),
    );

  const submit = async () => {
    let fileId = detail.option_form.file_id;
    if (file) {
      try {
        fileId = (await upload.mutateAsync({ file })).objectFileId;
      } catch {
        return; // The upload hook already said why.
      }
    }
    save.mutate({
      caseId: detail.id,
      version: detail.version,
      covers,
      optionFormAt: dayStartIso(formAt),
      optionFormFileId: fileId,
      cisGivenAt: dayStartIso(cisAt),
    });
  };

  const coverList = (options: typeof sections) => (
    <ul className="divide-y divide-slate-100">
      {options.map((option) => {
        const required = option.mandatory;
        return (
          <li key={option.code}>
            <label
              className={cn(
                'flex items-start gap-3 py-2.5',
                locked || required ? 'cursor-default' : 'cursor-pointer',
              )}
            >
              <Checkbox
                className="mt-0.5"
                checked={required || covers.includes(option.code)}
                disabled={locked || required}
                onCheckedChange={(next) => toggle(option.code, next === true)}
              />
              <span className="min-w-0 flex-1">
                <span className="block text-sm text-heading">{option.name}</span>
                {option.description ? (
                  <span className="block text-[11px] text-muted-foreground">
                    {option.description}
                  </span>
                ) : null}
                {required ? (
                  <span className="block text-[11px] text-amber-700">Required by law</span>
                ) : null}
              </span>
            </label>
          </li>
        );
      })}
    </ul>
  );

  return (
    <div className="space-y-4">
      <p className="text-xs text-muted-foreground">
        A car policy has four sections: I third-party liability (required by law), II cover for the
        people in the car, III personal accident for the owner-driver, and IV own damage to the car.
        Add-ons sit on top. The customer picks them on the signed Customer Option Form.
      </p>
      <SectionCard title="Policy sections">
        {sections.length ? (
          coverList(sections)
        ) : (
          <p className="text-sm text-muted-foreground">No sections set up.</p>
        )}
      </SectionCard>
      <SectionCard title="Add-ons">
        {addonOptions.length ? (
          coverList(addonOptions)
        ) : (
          <p className="text-sm text-muted-foreground">No add-ons set up.</p>
        )}
      </SectionCard>
      <SectionCard title="Customer papers">
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="grid content-start gap-1.5 text-xs font-medium text-heading">
            Customer Option Form signed on
            <DatePickerInput
              value={formAt}
              max={todayIso()}
              disabled={locked}
              onChange={setFormAt}
              aria-label="Customer Option Form signed on"
            />
          </label>
          <label className="grid content-start gap-1.5 text-xs font-medium text-heading">
            Customer Information Sheet given on
            <DatePickerInput
              value={cisAt}
              max={todayIso()}
              disabled={locked}
              onChange={setCisAt}
              aria-label="Customer Information Sheet given on"
            />
          </label>
          <div className="grid content-start gap-1.5 text-xs font-medium text-heading sm:col-span-2">
            <span>
              Signed Option Form copy{' '}
              <span className="font-normal text-muted-foreground">(optional)</span>
            </span>
            <div className="flex flex-wrap items-center gap-2">
              {detail.option_form.file_id && detail.permissions.can_download ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8"
                  onClick={() => void openInsuranceFile(detail.option_form.file_id!)}
                >
                  <Eye className="size-3.5" />
                  Open saved copy
                </Button>
              ) : null}
              {!locked && detail.permissions.can_upload ? (
                <Input
                  key={fileKey}
                  type="file"
                  className="h-9 max-w-80"
                  accept="application/pdf,image/jpeg,image/png,image/webp"
                  onChange={(event) => setFile(event.target.files?.[0] ?? null)}
                />
              ) : !detail.option_form.file_id ? (
                <span className="font-normal text-muted-foreground">No copy uploaded</span>
              ) : null}
            </div>
          </div>
        </div>
      </SectionCard>
      {!locked ? (
        <div className="flex justify-end">
          <Button disabled={!dirty || pending} onClick={() => void submit()}>
            {pending ? 'Saving…' : 'Save covers'}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
