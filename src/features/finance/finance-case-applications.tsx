'use client';

import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, MoreHorizontal, Plus, Send, Star } from 'lucide-react';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import {
  FormDialog,
  FormDialogCheckbox,
  FormDialogField,
  FormDialogSection,
} from '@/components/shared/form-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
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
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import {
  applicationStatusLabels,
  chooseFinanceApplication,
  emiFor,
  fetchFinanceLenders,
  rupees,
  saveFinanceApplication,
  updateFinanceApplication,
  type ApplicationAction,
  type ApplicationStatus,
  type FinanceApplication,
  type FinanceCaseDetail,
} from './finance-api';
import { CustomerMessageDialog } from './finance-case-documents';
import { dateTime, inputValue, numberOrNull, useFinanceAction } from './finance-case-shared';

const applicationVariant: Record<
  ApplicationStatus,
  'info' | 'indigo' | 'destructive' | 'success' | 'secondary'
> = {
  SUBMITTED: 'info',
  UNDER_REVIEW: 'indigo',
  QUERY_RAISED: 'destructive',
  APPROVED: 'success',
  REJECTED: 'secondary',
  WITHDRAWN: 'secondary',
};
const liveStatuses: ApplicationStatus[] = ['SUBMITTED', 'UNDER_REVIEW', 'QUERY_RAISED'];

export function FinanceCaseApplications({
  detail,
  editable,
}: {
  detail: FinanceCaseDetail;
  editable: boolean;
}) {
  const open = !['DISBURSED', 'REJECTED', 'CANCELLED'].includes(detail.status);
  const [applying, setApplying] = useState<FinanceApplication | 'new' | null>(null);
  const [actionFor, setActionFor] = useState<{
    application: FinanceApplication;
    action: ApplicationAction;
  } | null>(null);
  const [sharing, setSharing] = useState(false);
  const act = useFinanceAction(
    updateFinanceApplication,
    (input) =>
      ({
        UNDER_REVIEW: 'Marked under review',
        QUERY: 'Query saved — Sales has been told',
        QUERY_ANSWERED: 'Query answered, back under review',
        APPROVE: 'Approval saved',
        REJECT: 'Rejection saved',
        WITHDRAW: 'Application withdrawn',
      })[input.action],
    () => setActionFor(null),
  );
  const choose = useFinanceAction(chooseFinanceApplication, 'Offer chosen — the case is approved');

  const approved = detail.applications.filter((app) => app.status === 'APPROVED');
  const canApply = editable && open && !['APPROVED', 'DO_RECEIVED'].includes(detail.status);
  const offerLocked = ['DO_RECEIVED', 'DISBURSED'].includes(detail.status);

  return (
    <div className="space-y-4">
      {editable && open ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">
            Send to more than one lender to compare offers. Record each one here as the bank
            answers.
          </p>
          <div className="flex gap-2">
            {approved.length > 0 ? (
              <Button variant="outline" size="sm" onClick={() => setSharing(true)}>
                <Send className="size-3.5" />
                Share offers
              </Button>
            ) : null}
            {canApply ? (
              <Button size="sm" onClick={() => setApplying('new')}>
                <Plus className="size-3.5" />
                Apply to a lender
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {approved.length > 0 ? (
        <div className="overflow-hidden rounded-xl border border-slate-200/90">
          <p className="border-b bg-slate-50/70 px-4 py-2 text-xs font-semibold text-heading">
            Approved offers side by side
          </p>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Lender</TableHead>
                  <TableHead>Loan</TableHead>
                  <TableHead>Rate</TableHead>
                  <TableHead>Tenure</TableHead>
                  <TableHead>EMI</TableHead>
                  <TableHead>Fee</TableHead>
                  <TableHead>Total interest</TableHead>
                  <TableHead className="w-28" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {[...approved]
                  .sort((a, b) => (a.emi ?? Infinity) - (b.emi ?? Infinity))
                  .map((app, index) => (
                    <TableRow key={app.id} className={cn(app.chosen && 'bg-emerald-50/50')}>
                      <TableCell className="font-medium text-heading">
                        {app.lender_name}
                        {index === 0 && approved.length > 1 ? (
                          <span className="ml-1.5 text-[11px] font-normal text-emerald-700">
                            lowest EMI
                          </span>
                        ) : null}
                      </TableCell>
                      <TableCell className="tabular-nums">
                        {rupees(app.sanctioned_amount)}
                      </TableCell>
                      <TableCell className="tabular-nums">
                        {app.interest_rate === null ? '—' : `${app.interest_rate}%`}
                      </TableCell>
                      <TableCell>{app.tenure_months ? `${app.tenure_months} mo` : '—'}</TableCell>
                      <TableCell className="tabular-nums">{rupees(app.emi)}</TableCell>
                      <TableCell className="tabular-nums">{rupees(app.processing_fee)}</TableCell>
                      <TableCell className="tabular-nums">{rupees(app.total_interest)}</TableCell>
                      <TableCell>
                        {app.chosen ? (
                          <span className="inline-flex items-center gap-1 text-xs text-emerald-700">
                            <CheckCircle2 className="size-3.5" />
                            Chosen
                          </span>
                        ) : editable && open && !offerLocked ? (
                          <Button
                            variant="outline"
                            size="sm"
                            className="h-7 text-xs"
                            disabled={choose.isPending}
                            onClick={() =>
                              choose.mutate({
                                caseId: detail.id,
                                version: detail.version,
                                applicationId: app.id,
                              })
                            }
                          >
                            <Star className="size-3.5" />
                            Choose
                          </Button>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  ))}
              </TableBody>
            </Table>
          </div>
        </div>
      ) : null}

      {detail.applications.length === 0 ? (
        <p className="rounded-md border border-dashed p-8 text-center text-sm text-muted-foreground">
          Not sent to any lender yet.
          {canApply ? ' Collect the documents, then apply.' : ''}
        </p>
      ) : (
        <ul className="space-y-3">
          {detail.applications.map((app) => (
            <li key={app.id} className="rounded-xl border border-slate-200/90 bg-white p-4">
              <div className="flex items-start gap-3">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-heading">
                    {app.lender_name}
                    {app.customer_own_bank ? (
                      <span className="ml-1.5 text-[11px] font-normal text-muted-foreground">
                        customer&apos;s own bank
                      </span>
                    ) : null}
                  </p>
                  <p className="text-[11px] text-muted-foreground">
                    {[
                      app.application_number ? `No. ${app.application_number}` : 'No number yet',
                      app.scheme_name,
                      `sent ${dateTime(app.submitted_at)}`,
                      app.decided_at ? `decided ${dateTime(app.decided_at)}` : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                </div>
                <Badge
                  variant={applicationVariant[app.status]}
                  className="rounded px-2 py-0 text-[11px]"
                >
                  {applicationStatusLabels[app.status]}
                </Badge>
                {editable && open && app.status !== 'REJECTED' && app.status !== 'WITHDRAWN' ? (
                  <ApplicationMenu
                    application={app}
                    offerLocked={offerLocked}
                    onEdit={() => setApplying(app)}
                    onAction={(action) =>
                      action === 'UNDER_REVIEW' || action === 'QUERY_ANSWERED'
                        ? act.mutate({ applicationId: app.id, version: app.version, action })
                        : setActionFor({ application: app, action })
                    }
                  />
                ) : null}
              </div>
              <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1 text-xs sm:grid-cols-4">
                <div>
                  <dt className="text-muted-foreground">Asked for</dt>
                  <dd className="tabular-nums text-heading">{rupees(app.requested_amount)}</dd>
                </div>
                {app.status === 'APPROVED' ? (
                  <>
                    <div>
                      <dt className="text-muted-foreground">Sanctioned</dt>
                      <dd className="tabular-nums text-heading">{rupees(app.sanctioned_amount)}</dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">Rate · tenure</dt>
                      <dd className="text-heading">
                        {app.interest_rate ?? '—'}% · {app.tenure_months ?? '—'} mo
                      </dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">EMI</dt>
                      <dd className="tabular-nums text-heading">{rupees(app.emi)}</dd>
                    </div>
                  </>
                ) : app.interest_rate !== null ? (
                  <div>
                    <dt className="text-muted-foreground">Quoted rate</dt>
                    <dd className="text-heading">{app.interest_rate}%</dd>
                  </div>
                ) : null}
              </dl>
              {app.query_text && app.status === 'QUERY_RAISED' ? (
                <p className="mt-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-900">
                  <span className="font-semibold">
                    Lender asked ({dateTime(app.query_raised_at)}):
                  </span>{' '}
                  {app.query_text}
                </p>
              ) : app.query_text ? (
                <p className="mt-2 text-[11px] text-muted-foreground">
                  Query “{app.query_text}” answered {dateTime(app.query_resolved_at)}
                </p>
              ) : null}
              {app.rejection_reason ? (
                <p className="mt-2 text-xs text-muted-foreground">
                  {app.status === 'WITHDRAWN' ? 'Withdrawn' : 'Rejected'}: {app.rejection_reason}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      {applying ? (
        <ApplyDialog
          detail={detail}
          application={applying === 'new' ? null : applying}
          onClose={() => setApplying(null)}
        />
      ) : null}
      {actionFor ? (
        <ApplicationActionDialog
          detail={detail}
          application={actionFor.application}
          action={actionFor.action}
          pending={act.isPending}
          onClose={() => setActionFor(null)}
          onSubmit={(details) =>
            act.mutate({
              applicationId: actionFor.application.id,
              version: actionFor.application.version,
              action: actionFor.action,
              details,
            })
          }
        />
      ) : null}
      {sharing ? (
        <CustomerMessageDialog caseId={detail.id} kind="OFFERS" onClose={() => setSharing(false)} />
      ) : null}
    </div>
  );
}

function ApplicationMenu({
  application,
  offerLocked,
  onEdit,
  onAction,
}: {
  application: FinanceApplication;
  offerLocked: boolean;
  onEdit: () => void;
  onAction: (action: ApplicationAction) => void;
}) {
  const live = liveStatuses.includes(application.status);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="size-7"
          aria-label={`Actions for ${application.lender_name}`}
        >
          <MoreHorizontal className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {application.status === 'SUBMITTED' ? (
          <DropdownMenuItem onClick={() => onAction('UNDER_REVIEW')}>
            Lender is reviewing
          </DropdownMenuItem>
        ) : null}
        {live && application.status !== 'QUERY_RAISED' ? (
          <DropdownMenuItem onClick={() => onAction('QUERY')}>
            Lender raised a query…
          </DropdownMenuItem>
        ) : null}
        {application.status === 'QUERY_RAISED' ? (
          <DropdownMenuItem onClick={() => onAction('QUERY_ANSWERED')}>
            Query answered
          </DropdownMenuItem>
        ) : null}
        {live || (application.status === 'APPROVED' && !offerLocked) ? (
          <DropdownMenuItem onClick={() => onAction('APPROVE')}>
            {application.status === 'APPROVED' ? 'Change approved terms…' : 'Approved…'}
          </DropdownMenuItem>
        ) : null}
        {live ? (
          <DropdownMenuItem onClick={() => onAction('REJECT')}>Rejected…</DropdownMenuItem>
        ) : null}
        {live ? <DropdownMenuItem onClick={onEdit}>Edit application…</DropdownMenuItem> : null}
        {!application.chosen ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => onAction('WITHDRAW')}>Withdraw…</DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ApplyDialog({
  detail,
  application,
  onClose,
}: {
  detail: FinanceCaseDetail;
  application: FinanceApplication | null;
  onClose: () => void;
}) {
  const session = useWorkspaceSession();
  const lenders = useQuery({
    queryKey: ['finance-lenders', ...workspaceQueryScope(session), false],
    queryFn: ({ signal }) => fetchFinanceLenders(false, signal),
  });
  const available = (lenders.data?.rows ?? []).filter(
    (lender) => !lender.branch_ids || lender.branch_ids.includes(detail.branch_id),
  );
  const [ownBank, setOwnBank] = useState(application?.customer_own_bank ?? false);
  const [lenderId, setLenderId] = useState(application?.lender_id ?? '');
  const [lenderName, setLenderName] = useState(
    application?.customer_own_bank ? application.lender_name : '',
  );
  const [schemeId, setSchemeId] = useState(application?.scheme_id ?? '');
  const [number, setNumber] = useState(application?.application_number ?? '');
  const [amount, setAmount] = useState(
    inputValue(application?.requested_amount ?? detail.loan.loan_amount),
  );
  const [rate, setRate] = useState(inputValue(application?.interest_rate));
  const [tenure, setTenure] = useState(
    inputValue(application?.tenure_months ?? detail.loan.tenure_months),
  );
  const [override, setOverride] = useState('');
  const lender = available.find((row) => row.id === lenderId);
  const schemes = (lender?.schemes ?? []).filter((scheme) => scheme.active && !scheme.expired);
  const missing = detail.documents.filter(
    (doc) => doc.required && (doc.status === 'MISSING' || doc.status === 'REJECTED'),
  ).length;
  const needsOverride = !application && missing > 0;
  const save = useFinanceAction(
    saveFinanceApplication,
    application ? 'Application updated' : 'Application recorded',
    onClose,
  );
  const ready =
    (ownBank ? lenderName.trim().length >= 2 : Boolean(lenderId)) &&
    (!needsOverride || override.trim().length >= 5);

  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title={application ? `Edit ${application.lender_name} application` : 'Apply to a lender'}
      description="Record what you sent to the bank. The bank's own portal is used for the actual filing."
      size="lg"
      submitLabel={application ? 'Save' : 'Record application'}
      pending={save.isPending}
      submitDisabled={!ready}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          caseId: detail.id,
          applicationId: application?.id ?? null,
          version: application?.version ?? null,
          overrideNote: needsOverride ? override.trim() : null,
          application: {
            customer_own_bank: ownBank,
            lender_id: ownBank ? null : lenderId,
            lender_name: ownBank ? lenderName.trim() : null,
            scheme_id: ownBank ? null : schemeId || null,
            application_number: number.trim() || null,
            requested_amount: numberOrNull(amount),
            interest_rate: numberOrNull(rate),
            tenure_months: numberOrNull(tenure),
          },
        });
      }}
    >
      <FormDialogSection title="Lender" columns={2}>
        <FormDialogCheckbox
          checked={ownBank}
          onCheckedChange={setOwnBank}
          label="Customer's own bank"
          description="The customer arranged the loan; no dealer payout."
        />
        {ownBank ? (
          <FormDialogField label="Bank name" required>
            <Input
              value={lenderName}
              maxLength={120}
              onChange={(event) => setLenderName(event.target.value)}
            />
          </FormDialogField>
        ) : (
          <>
            <FormDialogField label="Lender" required>
              <Select
                value={lenderId}
                onValueChange={(value) => {
                  setLenderId(String(value));
                  setSchemeId('');
                }}
              >
                <SelectTrigger className="w-full" aria-label="Lender">
                  <SelectValue placeholder={lenders.isPending ? 'Loading…' : 'Pick a lender'} />
                </SelectTrigger>
                <SelectContent>
                  {available.map((row) => (
                    <SelectItem key={row.id} value={row.id}>
                      {row.name}
                      {row.approval_rate !== null ? ` · ${row.approval_rate}% approved` : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormDialogField>
            <FormDialogField label="Scheme" optional>
              <Select
                value={schemeId || 'none'}
                disabled={schemes.length === 0}
                onValueChange={(value) => {
                  const next = value === 'none' ? '' : String(value);
                  setSchemeId(next);
                  const scheme = schemes.find((row) => row.id === next);
                  if (scheme?.interest_rate !== null && scheme?.interest_rate !== undefined)
                    setRate(String(scheme.interest_rate));
                }}
              >
                <SelectTrigger className="w-full" aria-label="Scheme">
                  <SelectValue placeholder={schemes.length ? 'No scheme' : 'No live schemes'} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">No scheme</SelectItem>
                  {schemes.map((scheme) => (
                    <SelectItem key={scheme.id} value={scheme.id}>
                      {scheme.name}
                      {scheme.interest_rate !== null ? ` · ${scheme.interest_rate}%` : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormDialogField>
          </>
        )}
      </FormDialogSection>
      <FormDialogSection title="Application" columns={2}>
        <FormDialogField label="Application number" optional>
          <Input
            value={number}
            maxLength={80}
            onChange={(event) => setNumber(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Loan asked for ₹">
          <Input
            inputMode="decimal"
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Quoted rate %" optional>
          <Input
            inputMode="decimal"
            value={rate}
            onChange={(event) => setRate(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Tenure (months)" optional>
          <Input
            inputMode="numeric"
            value={tenure}
            onChange={(event) => setTenure(event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
      {needsOverride ? (
        <FormDialogSection
          title={`${missing} needed ${missing === 1 ? 'document is' : 'documents are'} still missing`}
          columns={1}
        >
          <FormDialogField
            label="Why it can go now"
            required
            hint="Kept on the case timeline and in the audit log"
          >
            <Textarea
              value={override}
              maxLength={300}
              placeholder="e.g. Lender accepts bank statement later"
              onChange={(event) => setOverride(event.target.value)}
            />
          </FormDialogField>
        </FormDialogSection>
      ) : null}
    </FormDialog>
  );
}

function ApplicationActionDialog({
  detail,
  application,
  action,
  pending,
  onClose,
  onSubmit,
}: {
  detail: FinanceCaseDetail;
  application: FinanceApplication;
  action: ApplicationAction;
  pending: boolean;
  onClose: () => void;
  onSubmit: (details: Record<string, string | number | null>) => void;
}) {
  const [text, setText] = useState('');
  const [amount, setAmount] = useState(
    inputValue(
      application.sanctioned_amount ?? application.requested_amount ?? detail.loan.loan_amount,
    ),
  );
  const [rate, setRate] = useState(
    inputValue(application.interest_rate ?? detail.loan.interest_rate),
  );
  const [tenure, setTenure] = useState(
    inputValue(application.tenure_months ?? detail.loan.tenure_months),
  );
  const [fee, setFee] = useState(
    inputValue(application.processing_fee ?? detail.loan.processing_fee),
  );
  const [emi, setEmi] = useState('');
  const approve = action === 'APPROVE';
  const worked =
    numberOrNull(amount) !== null && numberOrNull(rate) !== null && numberOrNull(tenure) !== null
      ? emiFor(numberOrNull(amount)!, numberOrNull(rate)!, numberOrNull(tenure)!)
      : null;
  const titles: Record<string, string> = {
    QUERY: `${application.lender_name} raised a query`,
    APPROVE: `${application.lender_name} approved`,
    REJECT: `${application.lender_name} rejected`,
    WITHDRAW: `Withdraw the ${application.lender_name} application`,
  };
  const ready = approve
    ? numberOrNull(amount) !== null && numberOrNull(rate) !== null && numberOrNull(tenure) !== null
    : action === 'WITHDRAW' || text.trim().length >= 3;
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title={titles[action] ?? 'Update application'}
      description={
        action === 'QUERY'
          ? 'The Sales Consultant is told what the bank needs, so they can ask the customer.'
          : approve
            ? 'Enter the terms from the sanction letter. Then choose the offer you will go with.'
            : undefined
      }
      size="md"
      destructive={action === 'REJECT' || action === 'WITHDRAW'}
      submitLabel={approve ? 'Save approval' : action === 'QUERY' ? 'Save query' : 'Save'}
      pending={pending}
      submitDisabled={!ready}
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit(
          approve
            ? {
                sanctioned_amount: numberOrNull(amount),
                interest_rate: numberOrNull(rate),
                tenure_months: numberOrNull(tenure),
                processing_fee: numberOrNull(fee),
                emi: numberOrNull(emi),
              }
            : { text: text.trim() || null },
        );
      }}
    >
      {approve ? (
        <FormDialogSection title="Sanctioned terms" columns={2}>
          <FormDialogField label="Sanctioned amount ₹" required>
            <Input
              inputMode="decimal"
              value={amount}
              onChange={(event) => setAmount(event.target.value)}
            />
          </FormDialogField>
          <FormDialogField label="Rate % a year" required>
            <Input
              inputMode="decimal"
              value={rate}
              onChange={(event) => setRate(event.target.value)}
            />
          </FormDialogField>
          <FormDialogField label="Tenure (months)" required>
            <Input
              inputMode="numeric"
              value={tenure}
              onChange={(event) => setTenure(event.target.value)}
            />
          </FormDialogField>
          <FormDialogField label="Processing fee ₹" optional>
            <Input
              inputMode="decimal"
              value={fee}
              onChange={(event) => setFee(event.target.value)}
            />
          </FormDialogField>
          <FormDialogField
            label="EMI ₹"
            optional
            hint={worked !== null ? `Leave empty to use ${rupees(worked)}` : undefined}
          >
            <Input
              inputMode="decimal"
              value={emi}
              onChange={(event) => setEmi(event.target.value)}
            />
          </FormDialogField>
        </FormDialogSection>
      ) : (
        <FormDialogSection
          title={action === 'QUERY' ? 'What the bank asked' : 'Reason'}
          columns={1}
        >
          <FormDialogField
            label={action === 'QUERY' ? 'Query' : 'Reason'}
            required={action !== 'WITHDRAW'}
            optional={action === 'WITHDRAW'}
          >
            <Textarea
              value={text}
              maxLength={500}
              placeholder={
                action === 'QUERY'
                  ? 'e.g. Latest 3 months salary slips, employer ID card'
                  : action === 'REJECT'
                    ? 'e.g. Low CIBIL, income not enough for EMI'
                    : 'e.g. Customer chose another bank'
              }
              onChange={(event) => setText(event.target.value)}
            />
          </FormDialogField>
        </FormDialogSection>
      )}
    </FormDialog>
  );
}
