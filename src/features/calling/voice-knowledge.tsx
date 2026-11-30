'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Globe, Plus, Sparkles, Trash2, Upload } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Progress } from '@/components/ui/progress';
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { voiceErrorMessage, voiceSend, voiceUpload } from './voice-api';
import type {
  KbCrawl,
  KbCrawls,
  KbDetails,
  KbDocument,
  KbDocumentStatus,
  KnowledgeBase,
} from './voice-types';
import { inr, useVoice, when } from './use-voice';

const MAX_UPLOAD_MB = 20;
const ACCEPT = '.txt,.md,.markdown,.pdf';

const documentStatus: Record<
  KbDocumentStatus,
  { label: string; variant: 'success' | 'warning' | 'destructive' | 'info' }
> = {
  pending: { label: 'Waiting', variant: 'info' },
  processing: { label: 'Reading', variant: 'warning' },
  ready: { label: 'Ready', variant: 'success' },
  failed: { label: 'Failed', variant: 'destructive' },
};

const crawlStage: Record<KbCrawl['status'], string> = {
  crawling: 'Reading the website',
  optimising: 'AI is cleaning up the pages',
  saving: 'Saving the pages',
  done: 'Done',
  failed: 'Failed',
};

const running = (crawl: KbCrawl | undefined) =>
  Boolean(crawl && ['crawling', 'optimising', 'saving'].includes(crawl.status));

const megabytes = (bytes: number | null | undefined) =>
  bytes == null ? '—' : `${(bytes / 1_048_576).toFixed(1)} MB`;

/** Every write here changes what the lists show; refresh this knowledge base's queries. */
function useKbRefresh(kbId?: string) {
  const queryClient = useQueryClient();
  return useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['voice', 'knowledge-bases'] });
    if (!kbId) return;
    for (const part of ['documents', 'crawls', 'details'])
      void queryClient.invalidateQueries({
        queryKey: ['voice', `knowledge-bases/${kbId}/${part}`],
      });
  }, [queryClient, kbId]);
}

function failToast(title: string) {
  return (error: unknown) =>
    toast.add({ type: 'error', title, description: voiceErrorMessage(error) });
}

function CreateKnowledgeBase({ onCreated }: { onCreated: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const refresh = useKbRefresh();
  const create = useMutation({
    meta: { toast: false },
    mutationFn: () => voiceSend<{ id: string }>('POST', 'knowledge-bases', { name: name.trim() }),
    onSuccess: (kb) => {
      refresh();
      setOpen(false);
      setName('');
      toast.add({ type: 'success', title: 'Knowledge base created' });
      onCreated(kb.id);
    },
    onError: failToast('Not created'),
  });
  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)}>
        <Plus className="size-4" /> New knowledge base
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New knowledge base</DialogTitle>
            <DialogDescription>
              Add the documents or website an AI agent may look up during a call: prices, offers,
              timings, the showroom address.
            </DialogDescription>
          </DialogHeader>
          <form
            className="grid gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              if (name.trim()) create.mutate();
            }}
          >
            <Label htmlFor="kb-name">Name</Label>
            <Input
              id="kb-name"
              value={name}
              maxLength={200}
              placeholder="MG Road showroom"
              onChange={(event) => setName(event.target.value)}
            />
          </form>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button disabled={!name.trim() || create.isPending} onClick={() => create.mutate()}>
              Create
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** Asks before removing; nothing is removed on a single click. */
function ConfirmDelete({
  open,
  title,
  description,
  pending,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  description: string;
  pending: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Keep it
          </Button>
          <Button variant="destructive" disabled={pending} onClick={onConfirm}>
            Remove
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DocumentsTab({ kb }: { kb: KnowledgeBase }) {
  const input = useRef<HTMLInputElement>(null);
  const refresh = useKbRefresh(kb.id);
  const [removing, setRemoving] = useState<KbDocument | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const docsPath = `knowledge-bases/${kb.id}/documents`;
  // Polls while a document is still being read.
  const docs = useVoice<{ documents: KbDocument[] }>(docsPath, (data) =>
    data?.documents.some((doc) => doc.status === 'pending' || doc.status === 'processing')
      ? 3000
      : false,
  );

  const upload = useMutation({
    meta: { toast: false },
    mutationFn: (file: File) => voiceUpload<{ document_id: string }>(docsPath, file),
    onSuccess: () => {
      refresh();
      toast.add({ type: 'success', title: 'Uploaded. It is being read now.' });
    },
    onError: failToast('Not uploaded'),
  });
  const remove = useMutation({
    meta: { toast: false },
    mutationFn: (doc: KbDocument) => voiceSend('DELETE', `${docsPath}/${doc.id}`),
    onSuccess: () => {
      refresh();
      setRemoving(null);
      toast.add({ type: 'success', title: 'Document removed' });
    },
    onError: failToast('Not removed'),
  });
  const optimise = useMutation({
    meta: { toast: false },
    mutationFn: (doc: KbDocument) =>
      voiceSend<{ optimised: boolean; reason: string | null; cost_inr: number }>(
        'POST',
        `${docsPath}/${doc.id}/optimise`,
      ),
    onSuccess: (outcome) => {
      refresh();
      setResult(
        outcome.optimised
          ? `Cleaned up by AI for ${inr(outcome.cost_inr)}. The tidy copy replaced the original.`
          : `Kept as it was (${inr(outcome.cost_inr)}): ${outcome.reason ?? 'the AI copy lost details'}.`,
      );
    },
    onError: failToast('Not cleaned up'),
  });

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <input
          ref={input}
          type="file"
          accept={ACCEPT}
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (!file) return;
            if (file.size > MAX_UPLOAD_MB * 1_048_576) {
              toast.add({
                type: 'error',
                title: 'File too large',
                description: `Up to ${MAX_UPLOAD_MB} MB.`,
              });
              return;
            }
            upload.mutate(file);
          }}
        />
        <Button size="sm" disabled={upload.isPending} onClick={() => input.current?.click()}>
          <Upload className="size-4" /> {upload.isPending ? 'Uploading…' : 'Upload document'}
        </Button>
        <span className="text-xs text-muted-foreground">
          PDF, Markdown or text, up to {MAX_UPLOAD_MB} MB.
        </span>
      </div>
      {result ? (
        <Alert>
          <AlertDescription>{result}</AlertDescription>
        </Alert>
      ) : null}
      {docs.isPending ? (
        <Skeleton className="h-32" />
      ) : docs.isError ? (
        <ErrorState reference="GDM-VOICE-KB-DOCS" onRetry={() => void docs.refetch()} />
      ) : docs.data.documents.length ? (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Document</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="text-right">Size</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {docs.data.documents.map((doc) => {
              const status = documentStatus[doc.status] ?? documentStatus.pending;
              const typed = doc.source_url?.startsWith('kb-details:');
              return (
                <TableRow key={doc.id}>
                  <TableCell>
                    <div className="font-medium">{typed ? 'Business details' : doc.filename}</div>
                    {doc.source_url && !typed ? (
                      <div className="max-w-xs truncate text-xs text-muted-foreground">
                        {doc.source_url}
                      </div>
                    ) : null}
                    {doc.error ? <div className="text-xs text-destructive">{doc.error}</div> : null}
                  </TableCell>
                  <TableCell>
                    <Badge variant={status.variant}>{status.label}</Badge>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {megabytes(doc.size_bytes)}
                  </TableCell>
                  <TableCell className="text-right">
                    <div className="flex justify-end gap-1">
                      {doc.status === 'ready' && !typed ? (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={optimise.isPending}
                          title="AI rewrites it into a clean note. It is replaced only when every price, phone number and email is kept."
                          onClick={() => optimise.mutate(doc)}
                        >
                          <Sparkles className="size-4" /> Clean up with AI
                        </Button>
                      ) : null}
                      <Button
                        size="icon"
                        variant="ghost"
                        aria-label={`Remove ${doc.filename}`}
                        onClick={() => setRemoving(doc)}
                      >
                        <Trash2 className="size-4" />
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      ) : (
        <EmptyState bare title="No documents yet" description="Upload a price list or brochure." />
      )}
      <ConfirmDelete
        open={removing !== null}
        title="Remove this document?"
        description="The AI agent stops using it straight away."
        pending={remove.isPending}
        onConfirm={() => removing && remove.mutate(removing)}
        onClose={() => setRemoving(null)}
      />
    </div>
  );
}

function WebsiteTab({ kb }: { kb: KnowledgeBase }) {
  const refresh = useKbRefresh(kb.id);
  const [url, setUrl] = useState('');
  const [pages, setPages] = useState('50');
  const path = `knowledge-bases/${kb.id}/crawls`;
  // Polls while an import runs, then refreshes the documents it added.
  const crawls = useVoice<KbCrawls>(path, (data) => (running(data?.crawls[0]) ? 3000 : false));
  const latest = crawls.data?.crawls[0];
  const importing = running(latest);
  const wasImporting = useRef(importing);
  useEffect(() => {
    if (wasImporting.current && !importing) refresh();
    wasImporting.current = importing;
  }, [importing, refresh]);

  const maxPages = Number(pages);
  const validPages = Number.isInteger(maxPages) && maxPages >= 1 && maxPages <= 200;
  const start = useMutation({
    meta: { toast: false },
    mutationFn: () =>
      voiceSend('POST', `knowledge-bases/${kb.id}/crawl`, {
        url: url.trim(),
        max_pages: maxPages,
      }),
    onSuccess: () => {
      refresh();
      toast.add({ type: 'success', title: 'Website import started' });
    },
    onError: failToast('Import not started'),
  });

  return (
    <div className="grid gap-4">
      <form
        className="grid gap-3 sm:grid-cols-[1fr_8rem_auto] sm:items-end"
        onSubmit={(event) => {
          event.preventDefault();
          if (url.trim() && validPages && !importing) start.mutate();
        }}
      >
        <div className="grid gap-1.5">
          <Label htmlFor="crawl-url">Website</Label>
          <Input
            id="crawl-url"
            value={url}
            placeholder="https://www.example-motors.in"
            onChange={(event) => setUrl(event.target.value)}
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="crawl-pages">Pages (1-200)</Label>
          <Input
            id="crawl-pages"
            type="number"
            min={1}
            max={200}
            value={pages}
            onChange={(event) => setPages(event.target.value)}
          />
        </div>
        <Button type="submit" disabled={!url.trim() || !validPages || start.isPending || importing}>
          <Globe className="size-4" /> Import
        </Button>
      </form>
      <p className="text-xs text-muted-foreground">
        Pages on the same site are read, cleaned up by AI and saved as documents. AI clean-up is
        charged to the calling balance.
      </p>
      {crawls.isPending ? (
        <Skeleton className="h-24" />
      ) : crawls.isError ? (
        <ErrorState reference="GDM-VOICE-KB-CRAWL" onRetry={() => void crawls.refetch()} />
      ) : crawls.data.crawls.length ? (
        <div className="grid gap-3">
          {crawls.data.crawls.map((crawl) => {
            const done = crawl.pages_saved + crawl.pages_skipped;
            const percent = crawl.pages_found ? Math.round((done / crawl.pages_found) * 100) : 0;
            return (
              <div key={crawl.id} className="grid gap-2 rounded-lg border p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="truncate text-sm font-medium">{crawl.url}</span>
                  <Badge
                    variant={
                      crawl.status === 'done'
                        ? 'success'
                        : crawl.status === 'failed'
                          ? 'destructive'
                          : 'warning'
                    }
                  >
                    {crawlStage[crawl.status]}
                  </Badge>
                </div>
                {running(crawl) ? <Progress value={percent} /> : null}
                <p className="text-xs text-muted-foreground">
                  {crawl.pages_found} found · {crawl.pages_saved} saved · {crawl.pages_skipped}{' '}
                  skipped
                  {crawl.ai_cost_inr != null ? ` · AI ${inr(crawl.ai_cost_inr)}` : ''} ·{' '}
                  {when(crawl.created_at)}
                </p>
                {crawl.error ? <p className="text-xs text-destructive">{crawl.error}</p> : null}
                {crawl.missing?.length ? (
                  <p className="text-xs text-amber-700">
                    The site does not say: {crawl.missing.join(', ')}. Add them under Business
                    details.
                  </p>
                ) : null}
              </div>
            );
          })}
          <p className="text-xs text-muted-foreground">
            AI clean-up so far: {inr(crawls.data.ai_cost_total_inr)}
          </p>
        </div>
      ) : (
        <EmptyState bare title="No website imported yet" />
      )}
    </div>
  );
}

function DetailsTab({ kb }: { kb: KnowledgeBase }) {
  const refresh = useKbRefresh(kb.id);
  const details = useVoice<KbDetails>(`knowledge-bases/${kb.id}/details`);
  const [draft, setDraft] = useState<Record<string, string> | null>(null);
  const save = useMutation({
    meta: { toast: false },
    mutationFn: (values: Record<string, string>) =>
      voiceSend('PUT', `knowledge-bases/${kb.id}/details`, { details: values }),
    onSuccess: () => {
      refresh();
      setDraft(null);
      toast.add({ type: 'success', title: 'Business details saved' });
    },
    onError: failToast('Not saved'),
  });
  if (details.isPending) return <Skeleton className="h-48" />;
  if (details.isError)
    return <ErrorState reference="GDM-VOICE-KB-DETAILS" onRetry={() => void details.refetch()} />;
  const values = draft ?? details.data.details;
  const missing = new Set(details.data.missing ?? []);
  return (
    <form
      className="grid gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate(values);
      }}
    >
      <p className="text-xs text-muted-foreground">
        The answers a customer asks for most. The agent reads them like any document; leave a field
        empty to skip it.
      </p>
      {details.data.checklist.map((item) => (
        <div key={item} className="grid gap-1.5">
          <Label htmlFor={`detail-${item}`} className="flex items-center gap-2">
            {item}
            {missing.has(item) && !values[item] ? (
              <Badge variant="warning">Not on the website</Badge>
            ) : null}
          </Label>
          <Textarea
            id={`detail-${item}`}
            rows={2}
            maxLength={1000}
            value={values[item] ?? ''}
            onChange={(event) => setDraft({ ...values, [item]: event.target.value })}
          />
        </div>
      ))}
      <div>
        <Button type="submit" disabled={draft === null || save.isPending}>
          Save details
        </Button>
      </div>
    </form>
  );
}

function KnowledgeBaseSheet({ kb, onClose }: { kb: KnowledgeBase; onClose: () => void }) {
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-2xl">
        <SheetHeader>
          <SheetTitle>{kb.name}</SheetTitle>
          <SheetDescription>
            {kb.ready_documents} of {kb.documents} documents ready · {megabytes(kb.size_bytes)}
          </SheetDescription>
        </SheetHeader>
        <Tabs defaultValue="documents" className="p-4">
          <TabsList>
            <TabsTrigger value="documents">Documents</TabsTrigger>
            <TabsTrigger value="website">Website import</TabsTrigger>
            <TabsTrigger value="details">Business details</TabsTrigger>
          </TabsList>
          <TabsContent value="documents" className="pt-3">
            <DocumentsTab kb={kb} />
          </TabsContent>
          <TabsContent value="website" className="pt-3">
            <WebsiteTab kb={kb} />
          </TabsContent>
          <TabsContent value="details" className="pt-3">
            <DetailsTab kb={kb} />
          </TabsContent>
        </Tabs>
      </SheetContent>
    </Sheet>
  );
}

/** Calling → Knowledge: what AI agents can look up during a call. */
export function KnowledgeWorkspace() {
  const kbs = useVoice<{ knowledge_bases: KnowledgeBase[]; embedding_model_ready?: boolean }>(
    'knowledge-bases',
  );
  const [openId, setOpenId] = useState<string | null>(null);
  const [removing, setRemoving] = useState<KnowledgeBase | null>(null);
  const refresh = useKbRefresh();
  const remove = useMutation({
    meta: { toast: false },
    mutationFn: (kb: KnowledgeBase) => voiceSend('DELETE', `knowledge-bases/${kb.id}`),
    onSuccess: () => {
      refresh();
      setRemoving(null);
      toast.add({ type: 'success', title: 'Knowledge base removed' });
    },
    onError: failToast('Not removed'),
  });

  if (kbs.isPending) return <Skeleton className="h-64 w-full" />;
  if (kbs.isError)
    return (
      <ErrorState
        title="The calling server did not answer"
        reference="GDM-VOICE-KB"
        onRetry={() => void kbs.refetch()}
      />
    );
  const list = kbs.data.knowledge_bases;
  const open = list.find((kb) => kb.id === openId);
  return (
    <SectionCard
      title="Knowledge bases"
      description="What AI agents can look up during a call. Open one to add documents or import a website."
      action={<CreateKnowledgeBase onCreated={setOpenId} />}
      flush
    >
      {kbs.data.embedding_model_ready === false ? (
        <div className="p-4 pb-0">
          <Alert variant="destructive">
            <AlertDescription>
              The calling server cannot read documents yet (its search model is missing). Ask
              platform support.
            </AlertDescription>
          </Alert>
        </div>
      ) : null}
      {list.length ? (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead className="text-right">Documents</TableHead>
              <TableHead className="text-right">Ready</TableHead>
              <TableHead className="text-right">Size</TableHead>
              <TableHead className="text-right">AI clean-up</TableHead>
              <TableHead>Created</TableHead>
              <TableHead className="w-10" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {list.map((kb) => (
              <TableRow
                key={kb.id}
                className="cursor-pointer"
                tabIndex={0}
                onClick={() => setOpenId(kb.id)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') setOpenId(kb.id);
                }}
              >
                <TableCell className="font-medium">{kb.name}</TableCell>
                <TableCell className="text-right tabular-nums">{kb.documents}</TableCell>
                <TableCell className="text-right tabular-nums">{kb.ready_documents}</TableCell>
                <TableCell className="text-right tabular-nums">
                  {megabytes(kb.size_bytes)}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {inr(kb.ai_cost_inr ?? 0)}
                </TableCell>
                <TableCell>{when(kb.created_at)}</TableCell>
                <TableCell>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={`Remove ${kb.name}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      setRemoving(kb);
                    }}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : (
        <EmptyState bare title="No knowledge bases yet" />
      )}
      {open ? <KnowledgeBaseSheet kb={open} onClose={() => setOpenId(null)} /> : null}
      <ConfirmDelete
        open={removing !== null}
        title={`Remove ${removing?.name ?? 'this knowledge base'}?`}
        description="Its documents are removed too, and agents using it stop finding answers in it."
        pending={remove.isPending}
        onConfirm={() => removing && remove.mutate(removing)}
        onClose={() => setRemoving(null)}
      />
    </SectionCard>
  );
}
