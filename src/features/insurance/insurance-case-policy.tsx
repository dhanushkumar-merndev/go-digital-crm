'use client';

import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  FilePenLine,
  FileSignature,
  Landmark,
  Pencil,
  RotateCcw,
  Send,
  ShieldCheck,
  Undo2,
  UserRoundCheck,
} from 'lucide-react';
import { useState, type ChangeEvent } from 'react';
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import {
  buyerTypeLabels,
  buyerTypes,
  endorsementTypeLabels,
  endorsementTypes,
  issueInsurancePolicy,
  ncbSourceLabels,
  ncbSources,
  paymentModeLabels,
  paymentModes,
  recordInsurancePayout,
  rupees,
  saveInsuranceEndorsement,
  setInsuranceOwnPolicy,
  submitInsuranceProposal,
  updateInsuranceCaseDetails,
  type EndorsementType,
  type InsuranceBuyerType,
  type InsuranceCaseDetail,
  type InsuranceCaseStatus,
  type InsuranceEndorsement,
  type NcbSource,
  type OwnPolicyInput,
  type PaymentMode,
} from './insurance-api';
import { openInsuranceFile, useInsuranceDocumentUpload } from './insurance-case-documents';
import {
  InfoItem,
  SectionCard,
  coverEnd,
  dateOnly,
  dateTime,
  inputValue,
  numberOrNull,
  todayIso,
  useInsuranceAction,
} from './insurance-case-shared';

type CaseProps = { detail: InsuranceCaseDetail; editable: boolean };

const fileAccept = 'application/pdf,image/jpeg,image/png,image/webp';
const maxFileBytes = 15 * 1024 * 1024;

/** A file picked for upload; over 15 MB is refused here so the save does not fail later. */
function pickFile(event: ChangeEvent<HTMLInputElement>, setFile: (file: File | null) => void) {
  const file = event.target.files?.[0] ?? null;
  if (file && file.size > maxFileBytes) {
    toast.add({
      type: 'error',
      title: 'File too large',
      description: 'The file is over 15 MB. Send a smaller scan or photo.',
    });
    event.target.value = '';
    setFile(null);
    return;
  }
  setFile(file);
}

/**
 * Uploads a file to this case (policy copy, endorsement copy). `send` gives the object id, null
 * when no file was picked, or undefined when the upload failed (the hook already said why).
 */
function useCaseFile(detail: InsuranceCaseDetail) {
  const upload = useInsuranceDocumentUpload({
    organizationId: detail.organization_id,
    caseId: detail.id,
    branchId: detail.branch_id,
  });
  return {
    pending: upload.isPending,
    send: async (file: File | null): Promise<string | null | undefined> => {
      if (!file) return null;
      try {
        return (await upload.mutateAsync({ file })).objectFileId;
      } catch {
        return undefined;
      }
    },
  };
}

function FileLink({
  detail,
  fileId,
  label,
}: {
  detail: InsuranceCaseDetail;
  fileId: string | null;
  label: string;
}) {
  if (!fileId || !detail.permissions.can_download) return null;
  return (
    <Button
      variant="link"
      size="sm"
      className="h-auto justify-start p-0 text-xs"
      onClick={() => void openInsuranceFile(fileId)}
    >
      <Eye className="size-3.5" />
      {label}
    </Button>
  );
}

function allocatedChassis(detail: InsuranceCaseDetail) {
  return detail.car.allocated?.chassis_number ?? null;
}
function allocatedEngine(detail: InsuranceCaseDetail) {
  return detail.car.allocated?.engine_number ?? null;
}

function CarNumber({ own, allocated }: { own: string | null; allocated: string | null }) {
  if (own) return <span className="font-mono text-xs">{own}</span>;
  if (allocated)
    return (
      <span>
        <span className="font-mono text-xs">{allocated}</span>
        <span className="ml-1.5 text-[11px] text-muted-foreground">from the allocated car</span>
      </span>
    );
  return <span className="text-muted-foreground">Not allocated yet</span>;
}

// ------------------------------------------------------------------ buyer and car

/** Buyer, KYC, no-claim bonus and the car's chassis and engine, for the Overview tab. */
export function InsuranceCaseDetailsCard({ detail, editable }: CaseProps) {
  const [open, setOpen] = useState(false);
  const canEdit = editable && detail.status !== 'CANCELLED';
  const hasNcb = detail.ncb.source !== 'NONE';
  return (
    <SectionCard
      title="Buyer and car"
      action={
        canEdit ? (
          <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
            <Pencil className="size-3.5" />
            Edit
          </Button>
        ) : null
      }
    >
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <InfoItem label="Buyer">{buyerTypeLabels[detail.buyer_type]}</InfoItem>
        <InfoItem label="KYC reference (CKYC no.)">{detail.kyc_reference ?? '—'}</InfoItem>
        <InfoItem label="No-claim bonus" className="sm:col-span-2">
          {ncbSourceLabels[detail.ncb.source]}
          {hasNcb && detail.ncb.percent !== null ? ` · ${detail.ncb.percent}%` : ''}
        </InfoItem>
        {hasNcb ? (
          <>
            <InfoItem label="Previous insurer">{detail.ncb.previous_insurer ?? '—'}</InfoItem>
            <InfoItem label="Previous policy no.">
              {detail.ncb.previous_policy_number ?? '—'}
            </InfoItem>
          </>
        ) : null}
        <InfoItem label="Chassis number" className="sm:col-span-2">
          <CarNumber own={detail.car.chassis_number} allocated={allocatedChassis(detail)} />
        </InfoItem>
        <InfoItem label="Engine number" className="sm:col-span-2">
          <CarNumber own={detail.car.engine_number} allocated={allocatedEngine(detail)} />
        </InfoItem>
      </div>
      {!hasNcb && detail.booking.exchange_required ? (
        <p className="mt-3 text-xs text-muted-foreground">
          This booking has a car in exchange. Its no-claim bonus can usually move to the new car.
        </p>
      ) : null}
      {open ? <DetailsDialog detail={detail} onClose={() => setOpen(false)} /> : null}
    </SectionCard>
  );
}

function DetailsDialog({ detail, onClose }: { detail: InsuranceCaseDetail; onClose: () => void }) {
  const [buyer, setBuyer] = useState<InsuranceBuyerType>(detail.buyer_type);
  const [kyc, setKyc] = useState(detail.kyc_reference ?? '');
  const [source, setSource] = useState<NcbSource>(detail.ncb.source);
  const [percent, setPercent] = useState(inputValue(detail.ncb.percent));
  const [previousInsurer, setPreviousInsurer] = useState(detail.ncb.previous_insurer ?? '');
  const [previousPolicy, setPreviousPolicy] = useState(detail.ncb.previous_policy_number ?? '');
  const [chassis, setChassis] = useState(detail.car.chassis_number ?? '');
  const [engine, setEngine] = useState(detail.car.engine_number ?? '');
  const save = useInsuranceAction(updateInsuranceCaseDetails, 'Details saved', onClose);
  const pct = numberOrNull(percent);
  const badPercent = source !== 'NONE' && pct !== null && (pct < 0 || pct > 65);
  const checklistChanges = buyer !== detail.buyer_type || source !== detail.ncb.source;
  const carChassis = allocatedChassis(detail);
  const carEngine = allocatedEngine(detail);
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title="Buyer and car details"
      description="Changing the buyer type or the no-claim bonus updates the document checklist."
      size="md"
      submitLabel="Save details"
      pending={save.isPending}
      submitDisabled={badPercent}
      onSubmit={(event) => {
        event.preventDefault();
        const ncb = source !== 'NONE';
        save.mutate({
          caseId: detail.id,
          version: detail.version,
          details: {
            buyer_type: buyer,
            kyc_reference: kyc.trim() || null,
            ncb_source: source,
            ncb_percent: ncb ? pct : null,
            previous_insurer: ncb ? previousInsurer.trim() || null : null,
            previous_policy_number: ncb ? previousPolicy.trim() || null : null,
            chassis_number: chassis.trim() || null,
            engine_number: engine.trim() || null,
          },
        });
      }}
    >
      <FormDialogSection title="Buyer" columns={2}>
        <FormDialogField label="Buyer type" hint="Decides the KYC documents">
          <Select value={buyer} onValueChange={(value) => setBuyer(value as InsuranceBuyerType)}>
            <SelectTrigger className="w-full" aria-label="Buyer type">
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
        <FormDialogField label="KYC reference (CKYC no.)" optional>
          <Input value={kyc} maxLength={40} onChange={(event) => setKyc(event.target.value)} />
        </FormDialogField>
      </FormDialogSection>

      <FormDialogSection
        title="No-claim bonus"
        description={
          detail.booking.exchange_required
            ? 'This booking has a car in exchange: its NCB can usually move to the new car.'
            : 'NCB moves from a car the customer no longer owns, with its previous policy.'
        }
        columns={2}
      >
        <FormDialogField label="NCB from" className="sm:col-span-2">
          <Select value={source} onValueChange={(value) => setSource(value as NcbSource)}>
            <SelectTrigger className="w-full" aria-label="NCB source">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ncbSources.map((item) => (
                <SelectItem key={item} value={item}>
                  {ncbSourceLabels[item]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        {source !== 'NONE' ? (
          <>
            <FormDialogField label="NCB %" hint="Usual slabs: 20, 25, 35, 45, 50">
              <Input
                inputMode="decimal"
                value={percent}
                onChange={(event) => setPercent(event.target.value)}
              />
            </FormDialogField>
            <FormDialogField label="Previous insurer" optional>
              <Input
                value={previousInsurer}
                maxLength={120}
                onChange={(event) => setPreviousInsurer(event.target.value)}
              />
            </FormDialogField>
            <FormDialogField label="Previous policy number" optional className="sm:col-span-2">
              <Input
                value={previousPolicy}
                maxLength={80}
                onChange={(event) => setPreviousPolicy(event.target.value)}
              />
            </FormDialogField>
          </>
        ) : null}
      </FormDialogSection>

      <FormDialogSection title="Car" columns={2}>
        <FormDialogField
          label="Chassis number"
          optional
          hint={
            carChassis ? `Leave empty to use the allocated car: ${carChassis}` : 'Not allocated yet'
          }
        >
          <Input
            value={chassis}
            maxLength={40}
            className="font-mono uppercase"
            onChange={(event) => setChassis(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField
          label="Engine number"
          optional
          hint={
            carEngine ? `Leave empty to use the allocated car: ${carEngine}` : 'Not allocated yet'
          }
        >
          <Input
            value={engine}
            maxLength={40}
            className="font-mono uppercase"
            onChange={(event) => setEngine(event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
      {badPercent ? (
        <p className="text-xs text-rose-600">NCB is between 0% and 65%.</p>
      ) : checklistChanges ? (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          The document checklist will be updated for the new buyer type or NCB.
        </p>
      ) : null}
    </FormDialog>
  );
}

// ------------------------------------------------------------------ proposal, policy, own policy

const proposalStatuses: readonly InsuranceCaseStatus[] = [
  'CUSTOMER_ACCEPTED',
  'PROPOSAL_SUBMITTED',
  'POLICY_ISSUED',
];
const ownPolicyStartStatuses: readonly InsuranceCaseStatus[] = [
  'QUOTE_PENDING',
  'QUOTE_SHARED',
  'CUSTOMER_ACCEPTED',
];

function missingRequiredDocuments(detail: InsuranceCaseDetail) {
  return detail.documents.filter(
    (doc) => doc.required && (doc.status === 'MISSING' || doc.status === 'REJECTED'),
  ).length;
}

/** Proposal and premium payment, the issued policy, or the customer's own policy. */
export function InsuranceCasePolicy({ detail, editable }: CaseProps) {
  const [dialog, setDialog] = useState<'proposal' | 'policy' | 'own-start' | null>(null);
  const open = detail.status !== 'CANCELLED';
  const loanPending = Boolean(detail.loan.bank) && detail.loan.pending;

  return (
    <div className="space-y-4">
      {loanPending ? (
        <p className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          <Landmark className="mt-0.5 size-3.5 shrink-0" />
          {detail.insured
            ? `Loan bank ${detail.loan.bank} is not on the policy yet — request a hypothecation endorsement.`
            : `Loan bank ${detail.loan.bank} has to be on the policy. Tell the insurer before it is issued.`}
        </p>
      ) : null}

      {detail.own_policy ? (
        <OwnPolicySection detail={detail} editable={editable && open} />
      ) : (
        <>
          <ProposalSection
            detail={detail}
            editable={editable && open}
            onOpen={() => setDialog('proposal')}
          />
          <PolicySection
            detail={detail}
            editable={editable && open}
            onOpen={() => setDialog('policy')}
          />
          {editable && ownPolicyStartStatuses.includes(detail.status) ? (
            <SectionCard
              title="Customer's own insurance"
              action={
                <Button size="sm" variant="outline" onClick={() => setDialog('own-start')}>
                  <UserRoundCheck className="size-3.5" />
                  Customer has own insurance
                </Button>
              }
            >
              <p className="text-sm text-muted-foreground">
                If the customer buys insurance themselves, check their policy instead of selling
                one. Dealer quotes are withdrawn.
              </p>
            </SectionCard>
          ) : null}
        </>
      )}

      {dialog === 'proposal' ? (
        <ProposalDialog detail={detail} onClose={() => setDialog(null)} />
      ) : null}
      {dialog === 'policy' ? (
        <PolicyDialog detail={detail} onClose={() => setDialog(null)} />
      ) : null}
      {dialog === 'own-start' ? (
        <OwnPolicyConfirmDialog detail={detail} action="START" onClose={() => setDialog(null)} />
      ) : null}
    </div>
  );
}

function ProposalSection({
  detail,
  editable,
  onOpen,
}: {
  detail: InsuranceCaseDetail;
  editable: boolean;
  onOpen: () => void;
}) {
  const shown =
    proposalStatuses.includes(detail.status) ||
    (detail.status === 'CANCELLED' && detail.proposal.submitted_at !== null);
  if (!shown) {
    return (
      <SectionCard title="Proposal">
        <p className="text-sm text-muted-foreground">
          The proposal goes to the insurer once the customer accepts a quote.
        </p>
      </SectionCard>
    );
  }
  const sent = detail.proposal.submitted_at !== null;
  const canSend =
    editable && (detail.status === 'CUSTOMER_ACCEPTED' || detail.status === 'PROPOSAL_SUBMITTED');
  const missing = missingRequiredDocuments(detail);
  const blockers = [
    detail.chosen_quote_id ? null : 'The customer has not chosen a quote yet.',
    detail.option_form.at ? null : 'Record the Customer Option Form in Covers.',
    missing > 0
      ? `${missing} required document${missing === 1 ? ' is' : 's are'} missing or rejected (Documents tab).`
      : null,
  ].filter((item): item is string => item !== null);
  const noCar =
    !(detail.car.chassis_number ?? allocatedChassis(detail)) ||
    !(detail.car.engine_number ?? allocatedEngine(detail));

  return (
    <SectionCard
      title="Proposal"
      action={
        canSend ? (
          <Button
            size="sm"
            variant={sent ? 'outline' : 'default'}
            disabled={!sent && blockers.length > 0}
            onClick={onOpen}
          >
            {sent ? <FilePenLine className="size-3.5" /> : <Send className="size-3.5" />}
            {sent ? 'Edit proposal' : 'Send proposal'}
          </Button>
        ) : null
      }
    >
      {sent ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <InfoItem label="Proposal no.">{detail.proposal.number ?? '—'}</InfoItem>
          <InfoItem label="Cover note no.">{detail.proposal.cover_note_number ?? '—'}</InfoItem>
          <InfoItem label="Sent">{dateTime(detail.proposal.submitted_at)}</InfoItem>
          <InfoItem label="Insurer">{detail.policy.insurer ?? '—'}</InfoItem>
          <InfoItem label="Premium paid">{rupees(detail.payment.amount)}</InfoItem>
          <InfoItem label="Paid by">
            {detail.payment.mode ? paymentModeLabels[detail.payment.mode] : '—'}
          </InfoItem>
          <InfoItem label="Payment reference">{detail.payment.reference ?? '—'}</InfoItem>
          <InfoItem label="Paid on">{dateOnly(detail.payment.paid_at)}</InfoItem>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          Send the proposal with the premium payment. The insurer then issues the policy.
        </p>
      )}
      {canSend && !sent && blockers.length > 0 ? (
        <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          <p className="flex items-center gap-1.5 font-medium">
            <AlertTriangle className="size-3.5" />
            Before the proposal can go:
          </p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5">
            {blockers.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {canSend && !sent && blockers.length === 0 && noCar ? (
        <p className="mt-3 text-xs text-muted-foreground">
          No chassis or engine number yet: Inventory has not allocated the car. You can type them in
          the proposal.
        </p>
      ) : null}
    </SectionCard>
  );
}

function ProposalDialog({ detail, onClose }: { detail: InsuranceCaseDetail; onClose: () => void }) {
  const sent = detail.proposal.submitted_at !== null;
  const [number, setNumber] = useState(detail.proposal.number ?? '');
  const [coverNote, setCoverNote] = useState(detail.proposal.cover_note_number ?? '');
  const [amount, setAmount] = useState(inputValue(detail.payment.amount ?? detail.premium.total));
  const [mode, setMode] = useState<PaymentMode>(detail.payment.mode ?? 'DEALER_COLLECTED');
  const [reference, setReference] = useState(detail.payment.reference ?? '');
  const [paidAt, setPaidAt] = useState(detail.payment.paid_at ?? todayIso());
  const [chassis, setChassis] = useState(
    detail.car.chassis_number ?? allocatedChassis(detail) ?? '',
  );
  const [engine, setEngine] = useState(detail.car.engine_number ?? allocatedEngine(detail) ?? '');
  const value = numberOrNull(amount);
  const save = useInsuranceAction(
    submitInsuranceProposal,
    sent ? 'Proposal updated' : 'Proposal sent to the insurer',
    onClose,
  );
  return (
    <FormDialog
      open
      onOpenChange={(next) => !next && onClose()}
      title={sent ? 'Edit proposal' : 'Send proposal'}
      description={`The signed proposal and premium go to ${detail.policy.insurer ?? 'the insurer'}. The chassis and engine numbers must match the car.`}
      size="md"
      submitLabel={sent ? 'Save proposal' : 'Send proposal'}
      pending={save.isPending}
      submitDisabled={value === null || value <= 0 || !chassis.trim() || !engine.trim()}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          caseId: detail.id,
          version: detail.version,
          proposal: {
            proposal_number: number.trim() || null,
            cover_note_number: coverNote.trim() || null,
            premium_paid_amount: value ?? 0,
            premium_payment_mode: mode,
            premium_payment_reference: reference.trim() || null,
            premium_paid_at: paidAt || null,
            chassis_number: chassis.trim() || null,
            engine_number: engine.trim() || null,
          },
        });
      }}
    >
      <FormDialogSection title="Proposal" columns={2}>
        <FormDialogField label="Proposal number" optional>
          <Input
            value={number}
            maxLength={80}
            onChange={(event) => setNumber(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Cover note number" optional hint="Temporary cover until issue">
          <Input
            value={coverNote}
            maxLength={80}
            onChange={(event) => setCoverNote(event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
      <FormDialogSection title="Premium payment" columns={2}>
        <FormDialogField
          label="Premium paid ₹"
          required
          hint={
            detail.premium.total !== null
              ? `Chosen quote: ${rupees(detail.premium.total)}`
              : undefined
          }
        >
          <Input
            inputMode="decimal"
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Paid by" required>
          <Select value={mode} onValueChange={(next) => setMode(next as PaymentMode)}>
            <SelectTrigger className="w-full" aria-label="Payment mode">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {paymentModes.map((item) => (
                <SelectItem key={item} value={item}>
                  {paymentModeLabels[item]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Payment reference" optional>
          <Input
            value={reference}
            maxLength={120}
            onChange={(event) => setReference(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Paid on" optional>
          <DatePickerInput
            value={paidAt}
            max={todayIso()}
            onChange={setPaidAt}
            aria-label="Premium paid on"
          />
        </FormDialogField>
      </FormDialogSection>
      <FormDialogSection
        title="Car"
        description={
          allocatedChassis(detail)
            ? 'Filled from the allocated car.'
            : 'The car is not allocated yet. Type the numbers from the invoice or the car.'
        }
        columns={2}
      >
        <FormDialogField label="Chassis number" required>
          <Input
            value={chassis}
            maxLength={40}
            className="font-mono uppercase"
            onChange={(event) => setChassis(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Engine number" required>
          <Input
            value={engine}
            maxLength={40}
            className="font-mono uppercase"
            onChange={(event) => setEngine(event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

function PolicySection({
  detail,
  editable,
  onOpen,
}: {
  detail: InsuranceCaseDetail;
  editable: boolean;
  onOpen: () => void;
}) {
  const issued = detail.status === 'POLICY_ISSUED' || detail.policy.number !== null;
  const canRecord = editable && detail.status === 'PROPOSAL_SUBMITTED';
  const canCorrect = editable && detail.status === 'POLICY_ISSUED';
  return (
    <SectionCard
      title="Policy"
      action={
        canRecord ? (
          <Button size="sm" onClick={onOpen}>
            <FileSignature className="size-3.5" />
            Record the policy
          </Button>
        ) : canCorrect ? (
          <Button size="sm" variant="outline" onClick={onOpen}>
            <Pencil className="size-3.5" />
            Correct policy details
          </Button>
        ) : null
      }
    >
      {issued ? (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <InfoItem label="Insurer">{detail.policy.insurer ?? '—'}</InfoItem>
            <InfoItem label="Policy no.">{detail.policy.number ?? '—'}</InfoItem>
            <InfoItem label="Starts">{dateOnly(detail.policy.start)}</InfoItem>
            <InfoItem label="IDV">{rupees(detail.premium.idv)}</InfoItem>
            <InfoItem label="Own damage ends">{dateOnly(detail.policy.od_end)}</InfoItem>
            <InfoItem label="Third party ends">{dateOnly(detail.policy.tp_end)}</InfoItem>
            <InfoItem label="Issued">{dateTime(detail.policy.issued_at)}</InfoItem>
            <InfoItem label="Loan bank on policy">
              {detail.loan.on_policy ? (detail.loan.policy_bank ?? 'Yes') : 'No'}
            </InfoItem>
          </div>
          <div className="mt-3 grid grid-cols-3 gap-3 rounded-lg bg-slate-50 p-3 sm:grid-cols-6">
            <InfoItem label="Own damage">{rupees(detail.premium.od)}</InfoItem>
            <InfoItem label="Third party">{rupees(detail.premium.tp)}</InfoItem>
            <InfoItem label="Personal accident">{rupees(detail.premium.pa)}</InfoItem>
            <InfoItem label="Add-ons">{rupees(detail.premium.addons)}</InfoItem>
            <InfoItem label="GST">{rupees(detail.premium.gst)}</InfoItem>
            <InfoItem label="Total premium">{rupees(detail.premium.total)}</InfoItem>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <FileLink
              detail={detail}
              fileId={detail.policy.file_id}
              label={detail.policy.file_name ? `Open ${detail.policy.file_name}` : 'Open policy'}
            />
            {detail.status === 'POLICY_ISSUED' ? (
              <span className="inline-flex items-center gap-1.5 rounded-md bg-emerald-50 px-2 py-1 text-xs font-medium text-emerald-800">
                <CheckCircle2 className="size-3.5" />
                Car insured
              </span>
            ) : null}
          </div>
        </>
      ) : (
        <p className="text-sm text-muted-foreground">
          {detail.status === 'PROPOSAL_SUBMITTED'
            ? 'When the insurer issues the policy, record its number, dates and the policy PDF.'
            : 'The policy is recorded after the proposal is sent.'}
        </p>
      )}
    </SectionCard>
  );
}

function PolicyDialog({ detail, onClose }: { detail: InsuranceCaseDetail; onClose: () => void }) {
  const firstIssue = detail.status !== 'POLICY_ISSUED';
  const odYears = detail.settings?.od_term_years ?? 1;
  const tpYears = detail.settings?.tp_term_years ?? 3;
  const initialStart = detail.policy.start ?? todayIso();
  const [number, setNumber] = useState(detail.policy.number ?? '');
  const [start, setStart] = useState(initialStart);
  const [odEnd, setOdEnd] = useState(detail.policy.od_end ?? coverEnd(initialStart, odYears));
  const [tpEnd, setTpEnd] = useState(detail.policy.tp_end ?? coverEnd(initialStart, tpYears));
  const [odEdited, setOdEdited] = useState(detail.policy.od_end !== null);
  const [tpEdited, setTpEdited] = useState(detail.policy.tp_end !== null);
  const [idv, setIdv] = useState(inputValue(detail.premium.idv));
  const [od, setOd] = useState(inputValue(detail.premium.od));
  const [tp, setTp] = useState(inputValue(detail.premium.tp));
  const [pa, setPa] = useState(inputValue(detail.premium.pa));
  const [addons, setAddons] = useState(inputValue(detail.premium.addons));
  const [gst, setGst] = useState(inputValue(detail.premium.gst));
  const [total, setTotal] = useState(inputValue(detail.premium.total));
  const [file, setFile] = useState<File | null>(null);
  const [onPolicy, setOnPolicy] = useState(detail.loan.on_policy || Boolean(detail.loan.bank));
  const [bank, setBank] = useState(detail.loan.policy_bank ?? detail.loan.bank ?? '');
  const parts = [od, tp, pa, addons, gst].map(numberOrNull);
  const sum = parts.every((part) => part === null)
    ? null
    : parts.reduce<number>((acc, part) => acc + (part ?? 0), 0);
  const totalValue = numberOrNull(total);
  const needsFile = firstIssue && !detail.policy.file_id;

  const caseFile = useCaseFile(detail);
  const save = useInsuranceAction(
    issueInsurancePolicy,
    firstIssue ? 'Policy recorded — car insured' : 'Policy details corrected',
    onClose,
  );
  const submit = async () => {
    const fileId = await caseFile.send(file);
    if (fileId === undefined) return;
    save.mutate({
      caseId: detail.id,
      version: detail.version,
      policy: {
        policy_number: number.trim(),
        policy_start: start,
        od_end: odEnd || null,
        tp_end: tpEnd || null,
        idv: numberOrNull(idv),
        od_premium: numberOrNull(od),
        tp_premium: numberOrNull(tp),
        pa_premium: numberOrNull(pa),
        addon_premium: numberOrNull(addons),
        gst_amount: numberOrNull(gst),
        total_premium: totalValue,
        policy_file_id: fileId,
        hypothecation_on_policy: onPolicy,
        hypothecation_bank: onPolicy ? bank.trim() || null : null,
      },
    });
  };

  const changeStart = (next: string) => {
    setStart(next);
    if (!next) return;
    if (!odEdited) setOdEnd(coverEnd(next, odYears));
    if (!tpEdited) setTpEnd(coverEnd(next, tpYears));
  };
  const money = (label: string, value: string, set: (next: string) => void, hint?: string) => (
    <FormDialogField label={label} hint={hint}>
      <Input inputMode="decimal" value={value} onChange={(event) => set(event.target.value)} />
    </FormDialogField>
  );

  return (
    <FormDialog
      open
      onOpenChange={(next) => !next && onClose()}
      title={firstIssue ? 'Record the policy' : 'Correct policy details'}
      description={`${detail.policy.insurer ?? 'Insurer'} policy for booking ${detail.booking.booking_number}. Own damage runs ${odYears} year${odYears === 1 ? '' : 's'} and third party ${tpYears} years unless the policy says otherwise.`}
      size="lg"
      submitLabel={firstIssue ? 'Record policy' : 'Save changes'}
      pending={caseFile.pending || save.isPending}
      submitDisabled={
        number.trim().length < 2 || !start || !odEnd || !tpEnd || (needsFile && !file)
      }
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <FormDialogSection title="Policy" columns={2}>
        <FormDialogField label="Policy number" required className="sm:col-span-2">
          <Input
            value={number}
            maxLength={80}
            onChange={(event) => setNumber(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Starts" required>
          <DatePickerInput
            value={start}
            clearable={false}
            onChange={changeStart}
            aria-label="Policy start"
          />
        </FormDialogField>
        <FormDialogField label="IDV ₹" hint="Insured declared value">
          <Input inputMode="decimal" value={idv} onChange={(event) => setIdv(event.target.value)} />
        </FormDialogField>
        <FormDialogField label="Own damage ends" required>
          <DatePickerInput
            value={odEnd}
            min={start || undefined}
            clearable={false}
            onChange={(next) => {
              setOdEnd(next);
              setOdEdited(true);
            }}
            aria-label="Own damage end"
          />
        </FormDialogField>
        <FormDialogField label="Third party ends" required>
          <DatePickerInput
            value={tpEnd}
            min={start || undefined}
            clearable={false}
            onChange={(next) => {
              setTpEnd(next);
              setTpEdited(true);
            }}
            aria-label="Third party end"
          />
        </FormDialogField>
      </FormDialogSection>

      <FormDialogSection title="Premium on the policy" columns={2}>
        {money('Own damage ₹', od, setOd)}
        {money('Third party ₹', tp, setTp)}
        {money('Personal accident ₹', pa, setPa)}
        {money('Add-ons ₹', addons, setAddons)}
        {money('GST ₹', gst, setGst)}
        {money(
          'Total premium ₹',
          total,
          setTotal,
          sum !== null && sum !== totalValue ? `Parts add up to ${rupees(sum)}` : undefined,
        )}
      </FormDialogSection>

      <FormDialogSection title="Policy copy and loan bank" columns={2}>
        <FormDialogField
          label="Policy PDF"
          required={needsFile}
          optional={!needsFile}
          hint={detail.policy.file_id ? 'Leave empty to keep the copy already uploaded' : undefined}
          className="sm:col-span-2"
        >
          <Input type="file" accept={fileAccept} onChange={(event) => pickFile(event, setFile)} />
        </FormDialogField>
        <FormDialogCheckbox
          checked={onPolicy}
          onCheckedChange={setOnPolicy}
          label="Loan bank is on the policy"
          description={
            detail.loan.bank
              ? `The car is on loan from ${detail.loan.bank}; the bank must be named on the policy.`
              : 'Tick when a bank is named on the policy (hypothecation).'
          }
        />
        {onPolicy ? (
          <FormDialogField label="Bank on the policy" className="sm:col-span-2">
            <Input value={bank} maxLength={160} onChange={(event) => setBank(event.target.value)} />
          </FormDialogField>
        ) : null}
      </FormDialogSection>
    </FormDialog>
  );
}

// ------------------------------------------------------------------ customer's own policy

type OwnForm = {
  insurer: string;
  policy_number: string;
  policy_start: string;
  od_end: string;
  tp_end: string;
  idv: string;
  total_premium: string;
  covers: string[];
  chassis_number: string;
  engine_number: string;
  hypothecation_on_policy: boolean;
  hypothecation_bank: string;
};

function ownFormFrom(detail: InsuranceCaseDetail): OwnForm {
  const mandatory = detail.cover_options
    .filter((cover) => cover.mandatory)
    .map((cover) => cover.code);
  return {
    insurer: detail.policy.insurer ?? '',
    policy_number: detail.policy.number ?? '',
    policy_start: detail.policy.start ?? '',
    od_end: detail.policy.od_end ?? '',
    tp_end: detail.policy.tp_end ?? '',
    idv: inputValue(detail.premium.idv),
    total_premium: inputValue(detail.premium.total),
    covers: Array.from(new Set([...mandatory, ...detail.covers])),
    chassis_number: detail.car.chassis_number ?? allocatedChassis(detail) ?? '',
    engine_number: detail.car.engine_number ?? allocatedEngine(detail) ?? '',
    hypothecation_on_policy: detail.loan.on_policy,
    hypothecation_bank: detail.loan.policy_bank ?? detail.loan.bank ?? '',
  };
}

function ownPayload(form: OwnForm): OwnPolicyInput {
  const payload: OwnPolicyInput = {
    covers: form.covers,
    hypothecation_on_policy: form.hypothecation_on_policy,
  };
  const text = (value: string) => value.trim() || undefined;
  const assign = <Key extends keyof OwnPolicyInput>(key: Key, value: OwnPolicyInput[Key]) => {
    if (value !== undefined) payload[key] = value;
  };
  assign('insurer', text(form.insurer));
  assign('policy_number', text(form.policy_number));
  assign('policy_start', form.policy_start || undefined);
  assign('od_end', form.od_end || undefined);
  assign('tp_end', form.tp_end || undefined);
  assign('idv', numberOrNull(form.idv) ?? undefined);
  assign('total_premium', numberOrNull(form.total_premium) ?? undefined);
  assign('chassis_number', text(form.chassis_number));
  assign('engine_number', text(form.engine_number));
  if (form.hypothecation_on_policy) assign('hypothecation_bank', text(form.hypothecation_bank));
  return payload;
}

function OwnPolicySection({ detail, editable }: CaseProps) {
  const verified = detail.status === 'OWN_POLICY';
  const [undoOpen, setUndoOpen] = useState(false);
  if (verified) return <OwnPolicyReadOnly detail={detail} />;
  return (
    <>
      <OwnPolicyForm detail={detail} editable={editable} onUndo={() => setUndoOpen(true)} />
      {undoOpen ? (
        <OwnPolicyConfirmDialog detail={detail} action="UNDO" onClose={() => setUndoOpen(false)} />
      ) : null}
    </>
  );
}

function OwnPolicyReadOnly({ detail }: { detail: InsuranceCaseDetail }) {
  const coverNames = detail.cover_options
    .filter((cover) => detail.covers.includes(cover.code))
    .map((cover) => cover.name);
  return (
    <SectionCard title="Customer's own policy">
      <p className="mb-3 inline-flex items-center gap-1.5 rounded-md bg-teal-50 px-2 py-1 text-xs font-medium text-teal-800">
        <ShieldCheck className="size-3.5" />
        Own policy checked — the car is insured
      </p>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <InfoItem label="Insurer">{detail.policy.insurer ?? '—'}</InfoItem>
        <InfoItem label="Policy no.">{detail.policy.number ?? '—'}</InfoItem>
        <InfoItem label="Starts">{dateOnly(detail.policy.start)}</InfoItem>
        <InfoItem label="Checked">{dateTime(detail.policy.issued_at)}</InfoItem>
        <InfoItem label="Own damage ends">{dateOnly(detail.policy.od_end)}</InfoItem>
        <InfoItem label="Third party ends">{dateOnly(detail.policy.tp_end)}</InfoItem>
        <InfoItem label="IDV">{rupees(detail.premium.idv)}</InfoItem>
        <InfoItem label="Premium">{rupees(detail.premium.total)}</InfoItem>
        <InfoItem label="Chassis on policy" className="sm:col-span-2">
          <span className="font-mono text-xs">{detail.car.chassis_number ?? '—'}</span>
        </InfoItem>
        <InfoItem label="Loan bank on policy" className="sm:col-span-2">
          {detail.loan.on_policy ? (detail.loan.policy_bank ?? 'Yes') : 'No'}
        </InfoItem>
      </div>
      {coverNames.length ? (
        <p className="mt-3 text-xs text-muted-foreground">Covers: {coverNames.join(', ')}</p>
      ) : null}
      <div className="mt-2">
        <FileLink
          detail={detail}
          fileId={detail.policy.file_id}
          label={detail.policy.file_name ? `Open ${detail.policy.file_name}` : 'Open policy'}
        />
      </div>
    </SectionCard>
  );
}

function OwnPolicyForm({
  detail,
  editable,
  onUndo,
}: {
  detail: InsuranceCaseDetail;
  editable: boolean;
  onUndo: () => void;
}) {
  const [form, setForm] = useState(() => ownFormFrom(detail));
  const [file, setFile] = useState<File | null>(null);
  const [fileKey, setFileKey] = useState(0);
  const [savedVersion, setSavedVersion] = useState(detail.version);
  if (savedVersion !== detail.version) {
    setSavedVersion(detail.version);
    setForm(ownFormFrom(detail));
    setFile(null);
    setFileKey((key) => key + 1);
  }
  const set = <Key extends keyof OwnForm>(key: Key, value: OwnForm[Key]) =>
    setForm((current) => ({ ...current, [key]: value }));
  const caseFile = useCaseFile(detail);
  const save = useInsuranceAction(setInsuranceOwnPolicy, ({ action }) =>
    action === 'VERIFY' ? 'Own policy checked — car insured' : 'Own policy saved',
  );
  const busy = caseFile.pending || save.isPending;
  const submit = async (action: 'SAVE' | 'VERIFY') => {
    const fileId = await caseFile.send(file);
    if (fileId === undefined) return;
    const policy = ownPayload(form);
    if (fileId) policy.policy_file_id = fileId;
    save.mutate({ caseId: detail.id, version: detail.version, action, policy });
  };
  const mandatoryMissing = detail.cover_options.some(
    (cover) => cover.mandatory && !form.covers.includes(cover.code),
  );
  const carChassis = allocatedChassis(detail);
  const chassisMismatch =
    carChassis !== null &&
    form.chassis_number.trim() !== '' &&
    form.chassis_number.trim().toUpperCase() !== carChassis.toUpperCase();
  const canVerify =
    form.insurer.trim() !== '' &&
    form.policy_number.trim() !== '' &&
    form.policy_start !== '' &&
    form.od_end !== '' &&
    form.tp_end !== '' &&
    form.chassis_number.trim() !== '' &&
    !mandatoryMissing &&
    (file !== null || detail.policy.file_id !== null);
  const missing = missingRequiredDocuments(detail);
  const text = (key: keyof OwnForm, label: string, extra?: { mono?: boolean; max?: number }) => (
    <FormDialogField label={label}>
      <Input
        value={form[key] as string}
        disabled={!editable}
        maxLength={extra?.max ?? 120}
        className={extra?.mono ? 'font-mono uppercase' : undefined}
        onChange={(event) => set(key, event.target.value as never)}
      />
    </FormDialogField>
  );
  const date = (key: 'policy_start' | 'od_end' | 'tp_end', label: string) => (
    <FormDialogField label={label}>
      <DatePickerInput
        value={form[key]}
        disabled={!editable}
        onChange={(value) =>
          key === 'policy_start'
            ? // A start date fills empty end dates from the dealership's terms (still editable).
              setForm((current) => ({
                ...current,
                policy_start: value,
                od_end:
                  current.od_end || !value
                    ? current.od_end
                    : coverEnd(value, detail.settings?.od_term_years ?? 1),
                tp_end:
                  current.tp_end || !value
                    ? current.tp_end
                    : coverEnd(value, detail.settings?.tp_term_years ?? 3),
              }))
            : set(key, value)
        }
        aria-label={label}
      />
    </FormDialogField>
  );

  return (
    <div className="space-y-4">
      <SectionCard
        title="Customer's own policy"
        action={
          editable ? (
            <Button size="sm" variant="outline" onClick={onUndo}>
              <Undo2 className="size-3.5" />
              Back to dealer quotes
            </Button>
          ) : null
        }
      >
        <p className="mb-3 text-sm text-muted-foreground">
          Enter the customer&apos;s policy, upload a copy, then check it covers this car.
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          {text('insurer', 'Insurer')}
          {text('policy_number', 'Policy number', { max: 80 })}
          {date('policy_start', 'Starts')}
          <FormDialogField label="IDV ₹">
            <Input
              inputMode="decimal"
              value={form.idv}
              disabled={!editable}
              onChange={(event) => set('idv', event.target.value)}
            />
          </FormDialogField>
          {date('od_end', 'Own damage ends')}
          {date('tp_end', 'Third party ends')}
          <FormDialogField label="Premium ₹">
            <Input
              inputMode="decimal"
              value={form.total_premium}
              disabled={!editable}
              onChange={(event) => set('total_premium', event.target.value)}
            />
          </FormDialogField>
          <FormDialogField
            label="Policy copy"
            hint={
              detail.policy.file_id ? 'Leave empty to keep the copy already uploaded' : undefined
            }
          >
            <Input
              key={fileKey}
              type="file"
              accept={fileAccept}
              disabled={!editable}
              onChange={(event) => pickFile(event, setFile)}
            />
          </FormDialogField>
        </div>
        <div className="mt-2">
          <FileLink
            detail={detail}
            fileId={detail.policy.file_id}
            label={detail.policy.file_name ? `Open ${detail.policy.file_name}` : 'Open policy'}
          />
        </div>
      </SectionCard>

      <SectionCard title="Covers on the policy">
        <div className="grid gap-2 sm:grid-cols-2">
          {detail.cover_options.map((cover) => {
            const checked = form.covers.includes(cover.code);
            return (
              <label
                key={cover.code}
                className="flex cursor-pointer items-start gap-2 rounded-lg border border-slate-200/80 bg-white p-2.5 text-sm has-[:disabled]:cursor-not-allowed"
              >
                <Checkbox
                  className="mt-0.5"
                  checked={checked}
                  disabled={!editable || (cover.mandatory && checked)}
                  onCheckedChange={(next) =>
                    set(
                      'covers',
                      next === true
                        ? [...form.covers, cover.code]
                        : form.covers.filter((code) => code !== cover.code),
                    )
                  }
                />
                <span className="grid gap-0.5">
                  <span className="font-medium text-heading">
                    {cover.name}
                    {cover.mandatory ? (
                      <span className="ml-1 text-[11px] font-normal text-muted-foreground">
                        required by law
                      </span>
                    ) : null}
                  </span>
                  {cover.description ? (
                    <span className="text-xs text-muted-foreground">{cover.description}</span>
                  ) : null}
                </span>
              </label>
            );
          })}
        </div>
      </SectionCard>

      <SectionCard title="Car and loan on the policy">
        <div className="grid gap-3 sm:grid-cols-2">
          {text('chassis_number', 'Chassis number', { mono: true, max: 40 })}
          {text('engine_number', 'Engine number', { mono: true, max: 40 })}
          <FormDialogCheckbox
            checked={form.hypothecation_on_policy}
            disabled={!editable}
            onCheckedChange={(checked) => set('hypothecation_on_policy', checked)}
            label="Loan bank is on the policy"
            description={
              detail.loan.bank
                ? `The car is on loan from ${detail.loan.bank}; the bank must be named on the policy.`
                : 'Tick when a bank is named on the policy (hypothecation).'
            }
          />
          {form.hypothecation_on_policy ? text('hypothecation_bank', 'Bank on the policy') : null}
        </div>
        {chassisMismatch ? (
          <p className="mt-3 flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            The chassis number does not match the allocated car ({carChassis}). The policy cannot be
            checked until it matches.
          </p>
        ) : null}
      </SectionCard>

      {editable ? (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {missing > 0 ? (
            <p className="mr-auto text-xs text-amber-800">
              {missing} required document{missing === 1 ? ' is' : 's are'} still missing or
              rejected.
            </p>
          ) : null}
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => {
              setForm(ownFormFrom(detail));
              setFile(null);
              setFileKey((key) => key + 1);
            }}
          >
            <RotateCcw className="size-3.5" />
            Undo changes
          </Button>
          <Button variant="outline" disabled={busy} onClick={() => void submit('SAVE')}>
            {busy ? 'Saving…' : 'Save details'}
          </Button>
          <Button
            disabled={busy || !canVerify || chassisMismatch || missing > 0}
            onClick={() => void submit('VERIFY')}
          >
            <ShieldCheck className="size-3.5" />
            Verify — car is insured
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function OwnPolicyConfirmDialog({
  detail,
  action,
  onClose,
}: {
  detail: InsuranceCaseDetail;
  action: 'START' | 'UNDO';
  onClose: () => void;
}) {
  const [note, setNote] = useState('');
  const save = useInsuranceAction(
    setInsuranceOwnPolicy,
    action === 'START' ? 'Marked as the customer’s own insurance' : 'Back to dealer quotes',
    onClose,
  );
  const start = action === 'START';
  return (
    <FormDialog
      open
      onOpenChange={(next) => !next && onClose()}
      title={start ? 'Customer has own insurance' : 'Back to dealer quotes'}
      description={
        start
          ? 'The dealer quotes on this case are withdrawn and the checklist switches to the customer’s own policy. You can switch back later.'
          : 'The own-policy details stay on the case, but it goes back to getting quotes from insurers.'
      }
      size="sm"
      submitLabel={start ? 'Customer has own insurance' : 'Back to dealer quotes'}
      pending={save.isPending}
      destructive={start && detail.quotes.some((quote) => quote.status !== 'WITHDRAWN')}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          caseId: detail.id,
          version: detail.version,
          action,
          policy: note.trim() ? { note: note.trim() } : undefined,
        });
      }}
    >
      <FormDialogField label="Note" optional>
        <Textarea
          value={note}
          rows={3}
          maxLength={500}
          placeholder={start ? 'Insurer the customer chose, why…' : 'Why…'}
          onChange={(event) => setNote(event.target.value)}
        />
      </FormDialogField>
    </FormDialog>
  );
}

// ------------------------------------------------------------------ endorsements

const endorsementVariant: Record<
  InsuranceEndorsement['status'],
  'warning' | 'success' | 'secondary'
> = {
  REQUESTED: 'warning',
  DONE: 'success',
  CANCELLED: 'secondary',
};
const endorsementStatusLabels: Record<InsuranceEndorsement['status'], string> = {
  REQUESTED: 'Requested',
  DONE: 'Done',
  CANCELLED: 'Cancelled',
};

/** Changes asked of the insurer after issue: loan bank, name, address, chassis or engine. */
export function InsuranceCaseEndorsements({ detail, editable }: CaseProps) {
  const [requesting, setRequesting] = useState(false);
  const [doneFor, setDoneFor] = useState<InsuranceEndorsement | null>(null);
  const [cancelFor, setCancelFor] = useState<InsuranceEndorsement | null>(null);
  const insured = detail.status === 'POLICY_ISSUED' || detail.status === 'OWN_POLICY';
  const canWork = editable && insured;

  return (
    <SectionCard
      title="Endorsements"
      action={
        canWork ? (
          <Button size="sm" variant="outline" onClick={() => setRequesting(true)}>
            <FilePenLine className="size-3.5" />
            Request endorsement
          </Button>
        ) : null
      }
    >
      {!insured && detail.endorsements.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          Endorsements are asked for once the car is insured.
        </p>
      ) : detail.endorsements.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No changes asked of the insurer.
          {detail.loan.pending && detail.loan.bank
            ? ` Request one to add ${detail.loan.bank} to the policy.`
            : ''}
        </p>
      ) : (
        <ul className="space-y-2">
          {detail.endorsements.map((item) => (
            <li key={item.id} className="rounded-lg border border-slate-200/90 bg-white p-3">
              <div className="flex items-start gap-3">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-heading">
                    {endorsementTypeLabels[item.endorsement_type]}
                  </p>
                  {item.details ? (
                    <p className="mt-0.5 text-xs text-heading-soft">{item.details}</p>
                  ) : null}
                  <p className="mt-1 text-[11px] text-muted-foreground">
                    {[
                      `Asked ${dateTime(item.requested_at)}${item.requested_by_name ? ` by ${item.requested_by_name}` : ''}`,
                      item.completed_at
                        ? `${item.status === 'DONE' ? 'done' : 'cancelled'} ${dateTime(item.completed_at)}`
                        : null,
                      item.endorsement_number ? `No. ${item.endorsement_number}` : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                  <FileLink
                    detail={detail}
                    fileId={item.file_id}
                    label={item.file_name ? `Open ${item.file_name}` : 'Open endorsement'}
                  />
                </div>
                <Badge
                  variant={endorsementVariant[item.status]}
                  className="rounded px-2 py-0 text-[11px]"
                >
                  {endorsementStatusLabels[item.status]}
                </Badge>
              </div>
              {canWork && item.status === 'REQUESTED' ? (
                <div className="mt-2 flex justify-end gap-2">
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 text-xs"
                    onClick={() => setCancelFor(item)}
                  >
                    Cancel
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    onClick={() => setDoneFor(item)}
                  >
                    <CheckCircle2 className="size-3.5" />
                    Mark done
                  </Button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      {requesting ? (
        <EndorsementRequestDialog detail={detail} onClose={() => setRequesting(false)} />
      ) : null}
      {doneFor ? (
        <EndorsementDoneDialog
          detail={detail}
          endorsement={doneFor}
          onClose={() => setDoneFor(null)}
        />
      ) : null}
      {cancelFor ? (
        <EndorsementCancelDialog
          detail={detail}
          endorsement={cancelFor}
          onClose={() => setCancelFor(null)}
        />
      ) : null}
    </SectionCard>
  );
}

function EndorsementRequestDialog({
  detail,
  onClose,
}: {
  detail: InsuranceCaseDetail;
  onClose: () => void;
}) {
  const [type, setType] = useState<EndorsementType>(
    detail.loan.pending ? 'HYPOTHECATION' : 'OTHER',
  );
  const [details, setDetails] = useState('');
  const save = useInsuranceAction(saveInsuranceEndorsement, 'Endorsement requested', onClose);
  return (
    <FormDialog
      open
      onOpenChange={(next) => !next && onClose()}
      title="Request endorsement"
      description="A change the insurer makes to the issued policy. Mark it done when the endorsement copy comes back."
      size="md"
      submitLabel="Request"
      pending={save.isPending}
      submitDisabled={type === 'OTHER' && details.trim().length < 3}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          caseId: detail.id,
          action: 'REQUEST',
          type,
          details: details.trim() || null,
        });
      }}
    >
      <FormDialogSection title="Endorsement" columns={1}>
        <FormDialogField label="What changes" required>
          <Select value={type} onValueChange={(next) => setType(next as EndorsementType)}>
            <SelectTrigger className="w-full" aria-label="Endorsement type">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {endorsementTypes.map((item) => (
                <SelectItem key={item} value={item}>
                  {endorsementTypeLabels[item]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField
          label="Details"
          required={type === 'OTHER'}
          optional={type !== 'OTHER'}
          hint={
            type === 'HYPOTHECATION' && detail.loan.bank
              ? `Leave empty for "Add ${detail.loan.bank}"`
              : undefined
          }
        >
          <Textarea
            value={details}
            rows={3}
            maxLength={1000}
            onChange={(event) => setDetails(event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

function EndorsementDoneDialog({
  detail,
  endorsement,
  onClose,
}: {
  detail: InsuranceCaseDetail;
  endorsement: InsuranceEndorsement;
  onClose: () => void;
}) {
  const [number, setNumber] = useState(endorsement.endorsement_number ?? '');
  const [file, setFile] = useState<File | null>(null);
  const caseFile = useCaseFile(detail);
  const save = useInsuranceAction(saveInsuranceEndorsement, 'Endorsement done', onClose);
  const submit = async () => {
    const fileId = await caseFile.send(file);
    if (fileId === undefined) return;
    save.mutate({
      caseId: detail.id,
      endorsementId: endorsement.id,
      version: endorsement.version,
      action: 'DONE',
      number: number.trim() || null,
      fileId,
    });
  };
  return (
    <FormDialog
      open
      onOpenChange={(next) => !next && onClose()}
      title="Endorsement done"
      description={`${endorsementTypeLabels[endorsement.endorsement_type]}: record what the insurer sent back.`}
      size="md"
      submitLabel="Mark done"
      pending={caseFile.pending || save.isPending}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <FormDialogSection title="From the insurer" columns={1}>
        <FormDialogField label="Endorsement number" optional>
          <Input
            value={number}
            maxLength={80}
            onChange={(event) => setNumber(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Endorsement copy" optional>
          <Input type="file" accept={fileAccept} onChange={(event) => pickFile(event, setFile)} />
        </FormDialogField>
      </FormDialogSection>
      {endorsement.endorsement_type === 'HYPOTHECATION' ? (
        <p className="text-xs text-muted-foreground">
          The loan bank is then marked as on the policy.
        </p>
      ) : null}
    </FormDialog>
  );
}

function EndorsementCancelDialog({
  detail,
  endorsement,
  onClose,
}: {
  detail: InsuranceCaseDetail;
  endorsement: InsuranceEndorsement;
  onClose: () => void;
}) {
  const save = useInsuranceAction(saveInsuranceEndorsement, 'Endorsement cancelled', onClose);
  return (
    <FormDialog
      open
      onOpenChange={(next) => !next && onClose()}
      title="Cancel endorsement"
      description={`${endorsementTypeLabels[endorsement.endorsement_type]} will no longer be asked of the insurer.`}
      size="sm"
      submitLabel="Cancel endorsement"
      cancelLabel="Keep it"
      destructive
      pending={save.isPending}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          caseId: detail.id,
          endorsementId: endorsement.id,
          version: endorsement.version,
          action: 'CANCEL',
        });
      }}
    >
      <p className="text-sm text-heading">
        {endorsement.details ?? endorsementTypeLabels[endorsement.endorsement_type]}
      </p>
    </FormDialog>
  );
}

// ------------------------------------------------------------------ payout (Manager only)

/** What the insurer pays the dealership on this policy. Only the Insurance Manager gets it. */
export function InsuranceCasePayout({ detail }: { detail: InsuranceCaseDetail }) {
  const [open, setOpen] = useState(false);
  const payout = detail.payout;
  if (!payout) return null;
  const issued = detail.status === 'POLICY_ISSUED';
  const percent = payout.percent ?? payout.insurer_percent;
  return (
    <SectionCard
      title="Insurer payout"
      action={
        issued && detail.permissions.is_lead ? (
          <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
            Update payout
          </Button>
        ) : null
      }
    >
      {issued ? (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <InfoItem label="Payout %">{percent === null ? '—' : `${percent}%`}</InfoItem>
            <InfoItem label="Expected">{rupees(payout.expected)}</InfoItem>
            <InfoItem label="Received">{rupees(payout.received)}</InfoItem>
            <InfoItem label="Received on">{dateOnly(payout.received_at)}</InfoItem>
          </div>
          {payout.reference ? (
            <p className="mt-2 text-xs text-muted-foreground">Reference: {payout.reference}</p>
          ) : null}
        </>
      ) : (
        <p className="text-sm text-muted-foreground">
          Payout is recorded once the dealer policy is issued.
        </p>
      )}
      <p className="mt-2 text-[11px] text-muted-foreground">Only Insurance Managers see payout.</p>
      {open ? <PayoutDialog detail={detail} onClose={() => setOpen(false)} /> : null}
    </SectionCard>
  );
}

function PayoutDialog({ detail, onClose }: { detail: InsuranceCaseDetail; onClose: () => void }) {
  const payout = detail.payout;
  const base = detail.premium.od;
  const [percent, setPercent] = useState(inputValue(payout?.percent ?? payout?.insurer_percent));
  const [expected, setExpected] = useState(inputValue(payout?.expected));
  const [received, setReceived] = useState(inputValue(payout?.received));
  const [receivedAt, setReceivedAt] = useState(payout?.received_at ?? '');
  const [reference, setReference] = useState(payout?.reference ?? '');
  const pct = numberOrNull(percent);
  const worked = pct !== null && base ? Math.round((base * pct) / 100) : null;
  const save = useInsuranceAction(recordInsurancePayout, 'Payout saved', onClose);
  return (
    <FormDialog
      open
      onOpenChange={(next) => !next && onClose()}
      title="Insurer payout"
      description="What the insurer pays the dealership on the own-damage premium. Only Insurance Managers see it."
      size="md"
      submitLabel="Save payout"
      pending={save.isPending}
      submitDisabled={
        (numberOrNull(received) !== null && !receivedAt) || (pct !== null && pct > 50)
      }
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
        <FormDialogField
          label="Payout %"
          hint={
            payout?.insurer_percent !== null && payout?.insurer_percent !== undefined
              ? `Insurer's rate: ${payout.insurer_percent}%`
              : 'From the insurer’s rate card'
          }
        >
          <Input
            inputMode="decimal"
            value={percent}
            onChange={(event) => setPercent(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField
          label="Expected ₹"
          hint={
            worked !== null
              ? `Leave empty for ${rupees(worked)} (${pct}% of ${rupees(base)} OD)`
              : undefined
          }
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
