'use client';

import { AlertTriangle } from 'lucide-react';
import { useState } from 'react';
import { FormDialogCheckbox, FormDialogField } from '@/components/shared/form-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  applicantTypeLabels,
  applicantTypes,
  emiFor,
  rupees,
  updateFinanceLoan,
  type ApplicantType,
  type FinanceCaseDetail,
  type LoanPatch,
} from './finance-api';
import {
  InfoItem,
  SectionCard,
  inputValue,
  numberOrNull,
  useFinanceAction,
} from './finance-case-shared';

type LoanForm = {
  applicant_type: ApplicantType;
  has_co_applicant: boolean;
  co_applicant_name: string;
  co_applicant_relation: string;
  credit_score: string;
  monthly_income: string;
  existing_emi: string;
  employer_name: string;
  on_road_price: string;
  loan_amount: string;
  down_payment: string;
  tenure_months: string;
  interest_rate: string;
  emi: string;
  processing_fee: string;
};

function formFrom(detail: FinanceCaseDetail): LoanForm {
  const loan = detail.loan;
  return {
    applicant_type: loan.applicant_type,
    has_co_applicant: loan.has_co_applicant,
    co_applicant_name: loan.co_applicant_name ?? '',
    co_applicant_relation: loan.co_applicant_relation ?? '',
    credit_score: inputValue(loan.credit_score),
    monthly_income: inputValue(loan.monthly_income),
    existing_emi: inputValue(loan.existing_emi),
    employer_name: loan.employer_name ?? '',
    on_road_price: inputValue(loan.on_road_price),
    loan_amount: inputValue(loan.loan_amount),
    down_payment: inputValue(loan.down_payment),
    tenure_months: inputValue(loan.tenure_months),
    interest_rate: inputValue(loan.interest_rate),
    emi: inputValue(loan.emi),
    processing_fee: inputValue(loan.processing_fee),
  };
}

const tenureChoices = [12, 24, 36, 48, 60, 72, 84];

/** Loan figures and the customer's eligibility. EMI follows the figures unless typed in. */
export function FinanceCaseLoan({
  detail,
  editable,
}: {
  detail: FinanceCaseDetail;
  editable: boolean;
}) {
  const [form, setForm] = useState(() => formFrom(detail));
  const [emiTyped, setEmiTyped] = useState(false);
  const [savedVersion, setSavedVersion] = useState(detail.version);
  if (savedVersion !== detail.version) {
    setSavedVersion(detail.version);
    setForm(formFrom(detail));
    setEmiTyped(false);
  }
  const set = <Key extends keyof LoanForm>(key: Key, value: LoanForm[Key]) =>
    setForm((current) => ({ ...current, [key]: value }));

  const loanAmount = numberOrNull(form.loan_amount);
  const rate = numberOrNull(form.interest_rate);
  const tenure = numberOrNull(form.tenure_months);
  const onRoad = numberOrNull(form.on_road_price);
  const income = numberOrNull(form.monthly_income);
  const existing = numberOrNull(form.existing_emi) ?? 0;
  const computedEmi =
    loanAmount !== null && rate !== null && tenure !== null
      ? emiFor(loanAmount, rate, tenure)
      : null;
  const emi = emiTyped ? numberOrNull(form.emi) : (computedEmi ?? numberOrNull(form.emi));
  const foir = income && income > 0 && emi !== null ? ((existing + emi) / income) * 100 : null;
  const margin = onRoad !== null && loanAmount !== null ? onRoad - loanAmount : null;
  const ltv = onRoad && loanAmount !== null ? (loanAmount / onRoad) * 100 : null;
  const totalInterest =
    emi !== null && tenure !== null && loanAmount !== null ? emi * tenure - loanAmount : null;

  const save = useFinanceAction(updateFinanceLoan, 'Loan details saved');
  const submit = () => {
    const patch: LoanPatch = {
      applicant_type: form.applicant_type,
      has_co_applicant: form.has_co_applicant,
      co_applicant_name: form.has_co_applicant ? form.co_applicant_name.trim() || null : null,
      co_applicant_relation: form.has_co_applicant
        ? form.co_applicant_relation.trim() || null
        : null,
      credit_score: numberOrNull(form.credit_score),
      monthly_income: income,
      existing_emi: numberOrNull(form.existing_emi),
      employer_name: form.employer_name.trim() || null,
      on_road_price: onRoad,
      loan_amount: loanAmount,
      down_payment: numberOrNull(form.down_payment),
      tenure_months: tenure,
      interest_rate: rate,
      processing_fee: numberOrNull(form.processing_fee),
    };
    if (emiTyped) patch.emi = numberOrNull(form.emi);
    save.mutate({ caseId: detail.id, version: detail.version, loan: patch });
  };

  const field = (
    key: keyof LoanForm,
    label: string,
    extra?: { hint?: string; prefix?: string },
  ) => (
    <FormDialogField label={label} hint={extra?.hint}>
      <Input
        inputMode="decimal"
        value={form[key] as string}
        disabled={!editable}
        onChange={(event) => {
          if (key === 'emi') setEmiTyped(true);
          set(key, event.target.value as never);
        }}
        placeholder={extra?.prefix ?? ''}
      />
    </FormDialogField>
  );

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 rounded-xl border border-slate-200/90 bg-slate-50/60 p-4 sm:grid-cols-4">
        <InfoItem label="EMI">{rupees(emi)}</InfoItem>
        <InfoItem label="Customer pays (margin)">{rupees(margin)}</InfoItem>
        <InfoItem label="Loan to value">{ltv === null ? '—' : `${ltv.toFixed(0)}%`}</InfoItem>
        <InfoItem label="Total interest">{rupees(totalInterest)}</InfoItem>
      </div>
      {foir !== null && foir > 50 ? (
        <p className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          EMIs take {foir.toFixed(0)}% of monthly income. Most lenders stop at 50–60%: ask for a
          larger down payment, a longer tenure or a co-applicant.
        </p>
      ) : null}

      <SectionCard title="Applicant">
        <div className="grid gap-3 sm:grid-cols-2">
          <FormDialogField label="Applicant type" hint="Decides the document checklist">
            <Select
              value={form.applicant_type}
              disabled={!editable}
              onValueChange={(value) => set('applicant_type', value as ApplicantType)}
            >
              <SelectTrigger className="w-full" aria-label="Applicant type">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {applicantTypes.map((type) => (
                  <SelectItem key={type} value={type}>
                    {applicantTypeLabels[type]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FormDialogField>
          <FormDialogField
            label={form.applicant_type === 'COMPANY' ? 'Company name' : 'Employer / business'}
          >
            <Input
              value={form.employer_name}
              disabled={!editable}
              maxLength={160}
              onChange={(event) => set('employer_name', event.target.value)}
            />
          </FormDialogField>
          {field('credit_score', 'Credit (CIBIL) score', { hint: '300–900' })}
          {field('monthly_income', 'Monthly income ₹')}
          {field('existing_emi', 'Existing EMIs ₹ / month')}
          <FormDialogField label="FOIR">
            <p className="flex h-10 items-center text-sm text-heading">
              {foir === null ? 'Enter income and loan' : `${foir.toFixed(1)}% of income`}
            </p>
          </FormDialogField>
          <FormDialogCheckbox
            checked={form.has_co_applicant}
            disabled={!editable}
            onCheckedChange={(checked) => set('has_co_applicant', checked)}
            label="Co-applicant / guarantor"
            description="Adds the co-applicant's documents to the checklist."
          />
          {form.has_co_applicant ? (
            <>
              <FormDialogField label="Co-applicant name">
                <Input
                  value={form.co_applicant_name}
                  disabled={!editable}
                  maxLength={160}
                  onChange={(event) => set('co_applicant_name', event.target.value)}
                />
              </FormDialogField>
              <FormDialogField label="Relation">
                <Input
                  value={form.co_applicant_relation}
                  disabled={!editable}
                  maxLength={60}
                  placeholder="Spouse, parent…"
                  onChange={(event) => set('co_applicant_relation', event.target.value)}
                />
              </FormDialogField>
            </>
          ) : null}
        </div>
      </SectionCard>

      <SectionCard title="Loan">
        <div className="grid gap-3 sm:grid-cols-2">
          {field('on_road_price', 'On-road price ₹', { hint: 'From the booking' })}
          {field('loan_amount', 'Loan amount ₹')}
          {field('down_payment', 'Down payment ₹')}
          <FormDialogField label="Tenure">
            <Select
              value={form.tenure_months || 'none'}
              disabled={!editable}
              onValueChange={(value) => set('tenure_months', value === 'none' ? '' : String(value))}
            >
              <SelectTrigger className="w-full" aria-label="Tenure">
                <SelectValue placeholder="Pick months" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none">Not set</SelectItem>
                {(tenureChoices.includes(Number(form.tenure_months)) || !form.tenure_months
                  ? tenureChoices
                  : [...tenureChoices, Number(form.tenure_months)].sort((a, b) => a - b)
                ).map((months) => (
                  <SelectItem key={months} value={String(months)}>
                    {months} months ({(months / 12).toFixed(months % 12 ? 1 : 0)} yr)
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FormDialogField>
          {field('interest_rate', 'Interest rate % a year')}
          {field('emi', 'EMI ₹', {
            hint:
              computedEmi !== null && !emiTyped ? `Worked out: ${rupees(computedEmi)}` : undefined,
          })}
          {field('processing_fee', 'Processing fee ₹')}
        </div>
      </SectionCard>

      {editable ? (
        <div className="flex justify-end gap-2">
          <Button
            variant="outline"
            onClick={() => {
              setForm(formFrom(detail));
              setEmiTyped(false);
            }}
          >
            Undo changes
          </Button>
          <Button disabled={save.isPending} onClick={submit}>
            {save.isPending ? 'Saving…' : 'Save loan details'}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
