'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import {
  CheckCircle2,
  Eye,
  FileUp,
  Loader2,
  MoreHorizontal,
  Plus,
  Send,
  XCircle,
} from 'lucide-react';
import { useRef, useState } from 'react';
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
import {
  downloadOperationalCaseDocument,
  uploadOperationalCaseDocument,
} from '@/features/operations/operational-case-api';
import { cn } from '@/lib/utils';
import {
  addInsuranceDocument,
  docGroupLabels,
  docGroups,
  insuranceErrorText,
  logInsuranceCustomerMessage,
  setInsuranceDocument,
  type CustomerMessageChannel,
  type CustomerMessageKind,
  type DocumentAction,
  type InsuranceCaseDetail,
  type InsuranceDocument,
} from './insurance-api';
import {
  InfoItem,
  SectionCard,
  dateTime,
  useInsuranceAction,
  useInvalidateInsurance,
} from './insurance-case-shared';

const documentStatus: Record<
  InsuranceDocument['status'],
  { label: string; variant: 'secondary' | 'info' | 'success' | 'destructive' }
> = {
  MISSING: { label: 'Missing', variant: 'secondary' },
  RECEIVED: { label: 'To check', variant: 'info' },
  VERIFIED: { label: 'Verified', variant: 'success' },
  REJECTED: { label: 'Rejected', variant: 'destructive' },
};

type UploadableDocument = Pick<InsuranceDocument, 'id' | 'version' | 'document_type'>;

/**
 * Upload one file to the case's private storage. With a checklist item it is attached to that
 * item (ATTACH); without one only the file id comes back, for a form that saves it itself (the
 * Option Form, the policy copy, an endorsement).
 */
export function useInsuranceDocumentUpload(input: {
  organizationId: string;
  caseId: string;
  branchId: string;
}) {
  const invalidate = useInvalidateInsurance();
  return useMutation({
    meta: { toast: false },
    mutationFn: async ({
      document,
      file,
    }: {
      document?: UploadableDocument | null;
      file: File;
    }): Promise<{ objectFileId: string }> => {
      if (file.size > 15 * 1024 * 1024) throw new Error('INSURANCE_FILE_TOO_LARGE');
      const objectFileId = await uploadOperationalCaseDocument({
        organizationId: input.organizationId,
        record: { id: input.caseId, branch_id: input.branchId, resource_type: 'insurance_case' },
        file,
      });
      if (document) {
        await setInsuranceDocument({
          documentId: document.id,
          version: document.version,
          action: 'ATTACH',
          fileId: objectFileId,
        });
      }
      return { objectFileId };
    },
    onSuccess: (_result, { document }) => {
      if (!document) return;
      toast.add({ type: 'success', title: `${document.document_type} uploaded` });
      invalidate();
    },
    onError: (error) => {
      const message = (error as Error).message;
      toast.add({
        type: 'error',
        title: 'Upload failed',
        description:
          message === 'INSURANCE_FILE_TOO_LARGE'
            ? 'The file is over 15 MB. Send a smaller scan or photo.'
            : insuranceErrorText(error),
      });
      invalidate();
    },
  });
}

export async function openInsuranceFile(objectFileId: string) {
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

export function InsuranceCaseDocuments({
  detail,
  editable,
}: {
  detail: InsuranceCaseDetail;
  editable: boolean;
}) {
  const { permissions } = detail;
  const open = detail.status !== 'CANCELLED';
  const upload = useInsuranceDocumentUpload({
    organizationId: detail.organization_id,
    caseId: detail.id,
    branchId: detail.branch_id,
  });
  const act = useInsuranceAction(
    setInsuranceDocument,
    (input) =>
      ({
        ATTACH: 'Uploaded',
        SEEN_OFFLINE: 'Marked as seen in person',
        VERIFY: 'Verified',
        REJECT: 'Rejected — Sales has been told',
        RESET: 'Back to missing',
        WAIVE: 'Marked not needed',
        REQUIRE: 'Marked needed',
      })[input.action],
  );
  const fileInput = useRef<HTMLInputElement>(null);
  const [uploadFor, setUploadFor] = useState<InsuranceDocument | null>(null);
  const [reasonFor, setReasonFor] = useState<{
    document: InsuranceDocument;
    action: DocumentAction;
  } | null>(null);
  const [adding, setAdding] = useState(false);
  const [asking, setAsking] = useState(false);

  const groups = docGroups
    .map((group) => ({ group, rows: detail.documents.filter((doc) => doc.doc_group === group) }))
    .filter((group) => group.rows.length > 0);
  const required = detail.documents.filter((doc) => doc.required);
  const done = required.filter((doc) => doc.status === 'VERIFIED').length;
  const missing = required.filter(
    (doc) => doc.status === 'MISSING' || doc.status === 'REJECTED',
  ).length;

  const pickFile = (document: InsuranceDocument) => {
    setUploadFor(document);
    fileInput.current?.click();
  };
  const run = (document: InsuranceDocument, action: DocumentAction) =>
    act.mutate({ documentId: document.id, version: document.version, action });

  return (
    <div className="space-y-4">
      <input
        ref={fileInput}
        type="file"
        className="hidden"
        accept="application/pdf,image/jpeg,image/png,image/webp"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file && uploadFor) upload.mutate({ document: uploadFor, file });
        }}
      />
      <div className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-200/90 bg-slate-50/60 p-4">
        <div className="min-w-48 flex-1">
          <p className="text-sm font-medium text-heading">
            {done} of {required.length} needed documents verified
          </p>
          <Progress
            className="mt-2 h-1.5"
            value={required.length ? (done / required.length) * 100 : 0}
            indicatorClassName={done === required.length ? 'bg-emerald-500' : undefined}
          />
          {detail.documents_requested_at ? (
            <p className="mt-1.5 text-[11px] text-muted-foreground">
              List last sent to the customer {dateTime(detail.documents_requested_at)}
            </p>
          ) : null}
        </div>
        {detail.kyc_reference ? (
          <InfoItem label="KYC reference" className="min-w-32">
            {detail.kyc_reference}
          </InfoItem>
        ) : null}
        {editable && open ? (
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={() => setAdding(true)}>
              <Plus className="size-3.5" />
              Add document
            </Button>
            <Button size="sm" disabled={missing === 0} onClick={() => setAsking(true)}>
              <Send className="size-3.5" />
              Send document list
            </Button>
          </div>
        ) : null}
      </div>

      {groups.length === 0 ? (
        <p className="rounded-md border border-dashed p-8 text-center text-sm text-muted-foreground">
          No checklist on this case.{' '}
          {editable && open ? 'Add the documents the insurer needs for KYC.' : ''}
        </p>
      ) : null}
      {groups.map((group) => (
        <SectionCard key={group.group} title={docGroupLabels[group.group]}>
          <ul className="divide-y divide-slate-100">
            {group.rows.map((document) => {
              const busy =
                (upload.isPending && upload.variables?.document?.id === document.id) ||
                (act.isPending && act.variables?.documentId === document.id);
              const status = documentStatus[document.status];
              return (
                <li key={document.id} className="flex items-start gap-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <p
                      className={cn(
                        'text-sm text-heading',
                        !document.required &&
                          'text-muted-foreground line-through decoration-slate-300',
                      )}
                    >
                      {document.document_type}
                      {!document.required ? (
                        <span className="ml-1.5 text-[11px] no-underline">not needed</span>
                      ) : null}
                    </p>
                    <p className="text-[11px] text-muted-foreground">
                      {document.seen_offline
                        ? `Original seen in person · ${document.verified_by_name ?? ''}`
                        : document.file_name
                          ? `${document.file_name} · ${document.uploaded_by_name ?? 'uploaded'} ${dateTime(document.uploaded_at)}`
                          : 'Not received yet'}
                      {document.status === 'VERIFIED' &&
                      !document.seen_offline &&
                      document.verified_by_name
                        ? ` · verified by ${document.verified_by_name}`
                        : ''}
                    </p>
                    {document.reject_reason ? (
                      <p className="text-[11px] text-rose-700">
                        Rejected: {document.reject_reason}
                      </p>
                    ) : null}
                  </div>
                  <Badge variant={status.variant} className="mt-0.5 rounded px-2 py-0 text-[11px]">
                    {status.label}
                  </Badge>
                  <div className="flex items-center gap-1">
                    {busy ? (
                      <Loader2 className="size-4 animate-spin text-muted-foreground" />
                    ) : null}
                    {document.object_file_id && permissions.can_download ? (
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-7"
                        aria-label={`Open ${document.document_type}`}
                        onClick={() => void openInsuranceFile(document.object_file_id!)}
                      >
                        <Eye className="size-4" />
                      </Button>
                    ) : null}
                    {editable && open && document.status === 'RECEIVED' ? (
                      <>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="size-7 text-emerald-700"
                          aria-label={`Verify ${document.document_type}`}
                          disabled={busy}
                          onClick={() => run(document, 'VERIFY')}
                        >
                          <CheckCircle2 className="size-4" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="size-7 text-rose-700"
                          aria-label={`Reject ${document.document_type}`}
                          disabled={busy}
                          onClick={() => setReasonFor({ document, action: 'REJECT' })}
                        >
                          <XCircle className="size-4" />
                        </Button>
                      </>
                    ) : null}
                    {open && permissions.can_upload && document.status !== 'VERIFIED' ? (
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-7 px-2 text-xs"
                        disabled={busy}
                        onClick={() => pickFile(document)}
                      >
                        <FileUp className="size-3.5" />
                        {document.object_file_id ? 'Replace' : 'Upload'}
                      </Button>
                    ) : null}
                    {editable && open ? (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-7"
                            aria-label={`More for ${document.document_type}`}
                          >
                            <MoreHorizontal className="size-4" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          {document.status !== 'VERIFIED' ? (
                            <DropdownMenuItem onClick={() => run(document, 'SEEN_OFFLINE')}>
                              Original seen in person
                            </DropdownMenuItem>
                          ) : null}
                          {document.status === 'VERIFIED' && permissions.can_upload ? (
                            <DropdownMenuItem onClick={() => pickFile(document)}>
                              Replace file
                            </DropdownMenuItem>
                          ) : null}
                          {document.status !== 'MISSING' ? (
                            <DropdownMenuItem onClick={() => run(document, 'RESET')}>
                              Back to missing
                            </DropdownMenuItem>
                          ) : null}
                          {permissions.is_lead ? (
                            <>
                              <DropdownMenuSeparator />
                              {document.required ? (
                                <DropdownMenuItem
                                  onClick={() => setReasonFor({ document, action: 'WAIVE' })}
                                >
                                  Not needed for this case…
                                </DropdownMenuItem>
                              ) : (
                                <DropdownMenuItem onClick={() => run(document, 'REQUIRE')}>
                                  Needed for this case
                                </DropdownMenuItem>
                              )}
                            </>
                          ) : null}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        </SectionCard>
      ))}

      {reasonFor ? (
        <DocumentReasonDialog
          document={reasonFor.document}
          action={reasonFor.action}
          pending={act.isPending}
          onClose={() => setReasonFor(null)}
          onSubmit={(reason) =>
            act.mutate(
              {
                documentId: reasonFor.document.id,
                version: reasonFor.document.version,
                action: reasonFor.action,
                reason,
              },
              { onSuccess: () => setReasonFor(null) },
            )
          }
        />
      ) : null}
      {adding ? <AddDocumentDialog caseId={detail.id} onClose={() => setAdding(false)} /> : null}
      <InsuranceMessageDialog
        caseId={detail.id}
        kind="DOCUMENTS"
        open={asking}
        onOpenChange={setAsking}
      />
    </div>
  );
}

function DocumentReasonDialog({
  document,
  action,
  pending,
  onClose,
  onSubmit,
}: {
  document: InsuranceDocument;
  action: DocumentAction;
  pending: boolean;
  onClose: () => void;
  onSubmit: (reason: string) => void;
}) {
  const [reason, setReason] = useState('');
  const reject = action === 'REJECT';
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={reject ? `Reject ${document.document_type}` : `${document.document_type} not needed`}
      description={
        reject
          ? 'The Sales Consultant is told the reason so they can ask the customer again.'
          : 'The proposal can go to the insurer without it. The reason stays on the timeline.'
      }
      size="md"
      destructive={reject}
      submitLabel={reject ? 'Reject document' : 'Mark not needed'}
      pending={pending}
      submitDisabled={reason.trim().length < 3}
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit(reason.trim());
      }}
    >
      <FormDialogSection title="Reason" columns={1}>
        <FormDialogField label={reject ? 'What is wrong with it' : 'Why it is not needed'} required>
          <Textarea
            value={reason}
            maxLength={300}
            placeholder={
              reject
                ? 'e.g. Blurred, last page missing, name does not match'
                : 'e.g. Insurer completed KYC on its own portal'
            }
            onChange={(event) => setReason(event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

function AddDocumentDialog({ caseId, onClose }: { caseId: string; onClose: () => void }) {
  const [name, setName] = useState('');
  const [required, setRequired] = useState(true);
  const add = useInsuranceAction(addInsuranceDocument, 'Document added to the checklist', onClose);
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Add a document"
      description="For papers this insurer asks for beyond the usual KYC checklist."
      size="md"
      submitLabel="Add"
      pending={add.isPending}
      submitDisabled={name.trim().length < 2}
      onSubmit={(event) => {
        event.preventDefault();
        add.mutate({ caseId, name: name.trim(), required });
      }}
    >
      <FormDialogSection title="Document" columns={1}>
        <FormDialogField label="Name" required>
          <Input
            value={name}
            maxLength={120}
            placeholder="e.g. Form 60, Previous policy copy"
            onChange={(event) => setName(event.target.value)}
          />
        </FormDialogField>
        <FormDialogCheckbox
          checked={required}
          onCheckedChange={setRequired}
          label="Needed before the proposal goes to the insurer"
        />
      </FormDialogSection>
    </FormDialog>
  );
}

const channels: readonly CustomerMessageChannel[] = ['WHATSAPP', 'SMS', 'EMAIL', 'CALL', 'OTHER'];
const channelLabels: Record<CustomerMessageChannel, string> = {
  WHATSAPP: 'WhatsApp',
  SMS: 'SMS',
  EMAIL: 'Email',
  CALL: 'Told on a call',
  OTHER: 'Other',
};
const messageTitles: Record<CustomerMessageKind, string> = {
  QUOTES: 'Share quotes with the customer',
  DOCUMENTS: 'Ask the customer for documents',
  POLICY: 'Send policy details',
};

/**
 * The CRM writes the message (quotes, missing documents, or the issued policy); the person sends
 * it from their phone or mail and marks it sent here. It is never shown as delivered by the CRM.
 */
export function InsuranceMessageDialog({
  caseId,
  kind,
  open,
  onOpenChange,
}: {
  caseId: string;
  kind: CustomerMessageKind;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  if (!open) return null;
  return <MessageDialogBody caseId={caseId} kind={kind} onClose={() => onOpenChange(false)} />;
}

function MessageDialogBody({
  caseId,
  kind,
  onClose,
}: {
  caseId: string;
  kind: CustomerMessageKind;
  onClose: () => void;
}) {
  const preview = useQuery({
    queryKey: ['insurance-case', caseId, 'message', kind],
    queryFn: () => logInsuranceCustomerMessage({ caseId, kind, channel: 'OTHER', mode: 'PREVIEW' }),
    gcTime: 0,
  });
  const [channel, setChannel] = useState<CustomerMessageChannel>('WHATSAPP');
  const [note, setNote] = useState('');
  const mark = useInsuranceAction(logInsuranceCustomerMessage, 'Marked as sent', onClose);
  const copy = async () => {
    if (!preview.data) return;
    try {
      await navigator.clipboard.writeText(preview.data.message);
      toast.add({ type: 'success', title: 'Message copied' });
    } catch {
      toast.add({
        type: 'error',
        title: 'Could not copy',
        description: 'Select the text and copy it.',
      });
    }
  };
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title={messageTitles[kind]}
      description="Copy the message, send it from your phone or mail, then mark it sent. It goes on the case and on Customer 360."
      size="md"
      submitLabel="Mark as sent"
      pending={mark.isPending}
      submitDisabled={!preview.data}
      footerExtra={
        <Button
          type="button"
          variant="outline"
          disabled={!preview.data}
          onClick={() => void copy()}
        >
          Copy message
        </Button>
      }
      onSubmit={(event) => {
        event.preventDefault();
        mark.mutate({ caseId, kind, channel, mode: 'MANUAL', note: note.trim() || null });
      }}
      error={preview.isError ? insuranceErrorText(preview.error) : undefined}
    >
      <FormDialogSection title="Message" columns={1}>
        <p className="whitespace-pre-wrap rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-heading">
          {preview.isPending ? 'Writing the message…' : (preview.data?.message ?? '')}
        </p>
      </FormDialogSection>
      <FormDialogSection title="How it went" columns={2}>
        <FormDialogField label="Sent by" required>
          <Select
            value={channel}
            onValueChange={(value) => setChannel(value as CustomerMessageChannel)}
          >
            <SelectTrigger className="w-full" aria-label="Sent by">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {channels.map((value) => (
                <SelectItem key={value} value={value}>
                  {channelLabels[value]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Note" optional>
          <Input value={note} maxLength={500} onChange={(event) => setNote(event.target.value)} />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}
