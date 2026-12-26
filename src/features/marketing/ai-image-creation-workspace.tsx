'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ImagePlus, Sparkles } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { PageHeader } from '@/components/shared/page-header';
import { AiImageCreationSkeleton } from '@/components/skeletons';
import { StatusBadge } from '@/components/shared/status-badge';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import type { PageSpec } from '@/lib/domain';
import {
  aiImagePromptSettingsKey,
  fetchAiImagePromptSettings,
  fetchAiImageWorkspace,
  getAiImageUrl,
  queueAiImage,
  saveAiImagePromptSettings,
  saveAiImageAsAsset,
  useAiImageUrls,
} from './ai-image-creation-api';

/**
 * The three parts the worker assembles around every request. They are edited
 * here rather than baked into the worker so a dealership can state how its
 * posters should look and what must never appear in one.
 */
export function PromptSettingsCard() {
  const client = useQueryClient();
  const settings = useQuery({
    queryKey: aiImagePromptSettingsKey,
    queryFn: fetchAiImagePromptSettings,
    staleTime: 300_000,
  });
  const save = useMutation({
    meta: { toast: false },
    mutationFn: saveAiImagePromptSettings,
    onSuccess: () => {
      toast.add({
        type: 'success',
        title: 'Guidance saved',
        description: 'It applies to the next image generated.',
      });
      void client.invalidateQueries({ queryKey: aiImagePromptSettingsKey });
      void client.invalidateQueries({ queryKey: ['marketing-desk', 'brand-kit'] });
    },
    onError: () =>
      toast.add({
        type: 'error',
        title: 'Guidance was not saved',
        description: 'Confirm marketing access, then try again.',
      }),
  });
  if (settings.isPending || settings.isError) return null;
  return (
    <Card className="shadow-none">
      <CardHeader>
        <CardTitle className="text-base">What every image follows</CardTitle>
        <CardDescription>
          In use now, for the whole dealership. What must never appear is added last, so
          nobody&apos;s own words can override it.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          key={settings.data.updated_at ?? 'new'}
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            save.mutate({
              systemPrompt: String(form.get('system_prompt') ?? ''),
              posterGuide: String(form.get('poster_guide') ?? ''),
              imagePolicy: String(form.get('image_policy') ?? ''),
            });
          }}
        >
          <label className="grid gap-1.5 text-sm font-medium">
            How pictures should look (system prompt)
            <Textarea
              name="system_prompt"
              rows={5}
              maxLength={4000}
              defaultValue={settings.data.system_prompt}
              placeholder="Produce a polished automobile-dealership marketing visual."
            />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            Poster layout
            <Textarea
              name="poster_guide"
              rows={5}
              maxLength={4000}
              defaultValue={settings.data.poster_guide}
              placeholder="Leave the upper third clear for a headline. Keep the vehicle centred."
            />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            Never show
            <Textarea
              name="image_policy"
              rows={5}
              maxLength={4000}
              defaultValue={settings.data.image_policy}
              placeholder="Never show competitor badges, number plates, pricing, or invented text."
            />
            <span className="text-xs font-normal text-muted-foreground">
              Write it as prohibitions. Applied to posters and every other template alike.
            </span>
          </label>
          <div className="flex justify-end">
            <Button size="sm" disabled={save.isPending}>
              {save.isPending ? 'Saving…' : 'Save guidance'}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

/**
 * Names a generated image so it can be found again. The library points at the
 * stored file rather than copying it, so this is metadata only.
 */
function SaveAssetDialog({ objectFileId, onClose }: { objectFileId: string; onClose: () => void }) {
  const save = useMutation({
    meta: { toast: false },
    mutationFn: saveAiImageAsAsset,
    onSuccess: (result) => {
      toast.add({
        type: 'success',
        title: result.replayed ? 'Already in the library' : 'Saved to library',
        description: `${result.name} can now be reused in a campaign.`,
      });
      onClose();
    },
    onError: () =>
      toast.add({
        type: 'error',
        title: 'Asset was not saved',
        description: 'The image must belong to a completed generation in this organisation.',
      }),
  });
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Save to asset library</DialogTitle>
          <DialogDescription>
            Naming it here is what makes it findable for a later campaign.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            save.mutate({
              objectFileId,
              name: String(form.get('name') ?? ''),
              tags: String(form.get('tags') ?? '')
                .split(',')
                .map((tag) => tag.trim())
                .filter(Boolean)
                .slice(0, 20),
            });
          }}
        >
          <label className="grid gap-1.5 text-sm font-medium">
            Asset name
            <Input
              name="name"
              required
              minLength={2}
              maxLength={180}
              placeholder="Diwali offer poster"
            />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            Tags
            <Input name="tags" maxLength={400} placeholder="diwali, offer, suv" />
            <span className="text-xs font-normal text-muted-foreground">
              Comma separated, up to 20. Stored lowercase.
            </span>
          </label>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save asset'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** `tabs`: AI Studio's tab row, drawn straight under the header (one tab strip per page). */
/** Why an image was not made, in words (never the raw code). */
function imageFailureText(code: string) {
  // The provider account itself is short (OpenRouter balance, or Google billing); CRM Credits are fine.
  if (code === 'AI_PROVIDER_OUT_OF_CREDIT')
    return 'The AI provider account needs balance or billing (OpenRouter top-up or Google billing). Ask your admin.';
  if (code === 'AI_PROVIDER_RATE_LIMITED')
    return 'The image provider is busy. Try again in a minute.';
  if (code.includes('CREDIT')) return 'Not enough Credits. Ask your Manager or admin to top up.';
  if (code.includes('CONNECTION') || code.includes('CREDENTIAL') || code.includes('KEY'))
    return 'The image provider connection needs your admin.';
  if (code.includes('SAFETY') || code.includes('POLICY') || code.includes('BLOCKED'))
    return 'The provider refused this description. Reword it and try again.';
  return 'The image could not be made. Try again; Credits are refunded when it fails.';
}

const providerNames: Record<string, string> = {
  openrouter: 'OpenRouter',
  google_ai: 'Google AI',
  google_gemini: 'Google AI',
};
/** The worker's ideas, in the order several pictures take them (ai_image.rs IDEAS). */
const variationIdeas = ['hero car', 'people', 'close-up', 'bold and graphic'];

const templateNames: Record<string, string> = {
  SOCIAL_POST: 'Social post',
  BANNER: 'Banner',
  STORY_REEL: 'Story / reel',
  WHATSAPP_POST: 'WhatsApp post',
};

/** "google/gemini-3.1-flash-image" → "Gemini 3.1 Flash Image": the model a person would name. */
function modelName(model: string) {
  const last = model.split('/').pop() ?? model;
  return last
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => (/^\d/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(' ');
}

function connectionLabel(item: { provider_key: string; image_model: string }) {
  const provider = providerNames[item.provider_key] ?? 'AI';
  return item.image_model ? `${modelName(item.image_model)} · ${provider}` : provider;
}

/** A failure of the provider account, not of this prompt: every try fails until it is fixed. */
const accountProblem = (code: string | null) =>
  code === 'AI_PROVIDER_OUT_OF_CREDIT' ||
  Boolean(code && (code.includes('CONNECTION') || code.includes('CREDENTIAL')));

export function AiImageCreationWorkspace({
  spec,
  tabs,
  onUseInPost,
}: {
  spec: PageSpec;
  tabs?: ReactNode;
  /** AI Studio: put a finished image straight into a new post (saved to the library first). */
  onUseInPost?: (assetId: string) => void;
}) {
  const client = useQueryClient();
  const workspace = useQuery({
    queryKey: ['ai-image-creation'],
    queryFn: fetchAiImageWorkspace,
    refetchInterval: 8_000,
    staleTime: 5_000,
  });
  const [connectionId, setConnectionId] = useState('');
  const [savingAsset, setSavingAsset] = useState<string | null>(null);
  const [template, setTemplate] = useState('SOCIAL_POST');
  const [style, setStyle] = useState('REALISTIC');
  const [ratio, setRatio] = useState('1:1');
  const [count, setCount] = useState('1');
  const [addLogo, setAddLogo] = useState(true);
  const [addFooter, setAddFooter] = useState(true);
  const selected = connectionId || workspace.data?.connections[0]?.id || '';
  const queue = useMutation({
    meta: { toast: false },
    mutationFn: (form: FormData) =>
      queueAiImage({
        organization_id: workspace.data?.organization_id,
        connection_id: selected,
        prompt: String(form.get('prompt') ?? ''),
        template_key: template,
        object_type: 'CAR_EXTERIOR',
        style_key: style,
        aspect_ratio: ratio,
        output_count: Number(count),
        add_logo: addLogo,
        add_footer: addFooter,
      }),
    onSuccess: () => {
      toast.add({
        type: 'success',
        title: 'Image generation queued',
        description: 'The result will appear here when the secure background job completes.',
      });
      void client.invalidateQueries({ queryKey: ['ai-image-creation'] });
    },
    onError: () =>
      toast.add({
        type: 'error',
        title: 'Image was not queued',
        description: 'Verify the connected image provider and available Credits, then retry.',
      }),
  });
  const thumbnails = useAiImageUrls(
    (workspace.data?.recent ?? []).flatMap((generation) =>
      generation.outputs.map((output) => output.object_file_id),
    ),
  );
  const image = useMutation({
    meta: { toast: false },
    mutationFn: getAiImageUrl,
    onError: () =>
      toast.add({
        type: 'error',
        title: 'Preview is unavailable',
        description: 'The secure preview link could not be created. Try again shortly.',
      }),
  });
  if (workspace.isPending) return <AiImageCreationSkeleton />;
  if (workspace.isError || !workspace.data)
    return (
      <Alert>
        <AlertTitle>AI image creation is unavailable</AlertTitle>
        <AlertDescription>
          Confirm marketing access and deploy the AI image workflow.
        </AlertDescription>
      </Alert>
    );
  const connections = workspace.data.connections;
  const brand = workspace.data.brand;
  const outputs = workspace.data.recent.flatMap((generation) => generation.outputs);
  const latest = workspace.data.recent[0];
  const current = connections.find((item) => item.id === selected);
  return (
    <div className="mx-auto w-full space-y-5">
      <PageHeader spec={{ ...spec, primaryAction: undefined }} />
      {tabs}
      {connections.length === 0 ? (
        <Alert>
          <AlertTitle>AI images are not connected yet</AlertTitle>
          <AlertDescription>
            Ask your admin to connect an image provider (OpenRouter) under Integrations. Captions
            and ideas still work.
          </AlertDescription>
        </Alert>
      ) : accountProblem(latest?.safe_error_code ?? null) ? (
        <Alert className="border-amber-200 bg-amber-50 text-amber-900">
          <AlertTitle>Image making is paused</AlertTitle>
          <AlertDescription>
            {imageFailureText(latest?.safe_error_code ?? '')} Your Credits were refunded; once it is
            fixed, Generate works again.
          </AlertDescription>
        </Alert>
      ) : null}
      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_420px]">
        <Card className="shadow-none">
          <CardHeader>
            <CardTitle className="text-base">Create image</CardTitle>
            <CardDescription>
              Describe the picture you need. It stays private to your dealership until you save it
              to the Asset Library or use it in a post.
              {current ? ` Made with ${connectionLabel(current)}.` : ''}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form
              className="space-y-4"
              onSubmit={(event) => {
                event.preventDefault();
                setConnectionId(selected);
                queue.mutate(new FormData(event.currentTarget));
              }}
            >
              {connections.length > 1 ? (
                <label className="grid gap-1.5 text-sm font-medium">
                  Image model
                  <Select value={selected} onValueChange={setConnectionId}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {connections.map((item) => (
                        <SelectItem key={item.id} value={item.id}>
                          {connectionLabel(item)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </label>
              ) : null}
              <label className="grid gap-1.5 text-sm font-medium">
                Template
                <Select value={template} onValueChange={setTemplate}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="SOCIAL_POST">Social post</SelectItem>
                    <SelectItem value="BANNER">Banner</SelectItem>
                    <SelectItem value="STORY_REEL">Story / reel</SelectItem>
                    <SelectItem value="WHATSAPP_POST">WhatsApp post</SelectItem>
                  </SelectContent>
                </Select>
              </label>
              <label className="grid gap-1.5 text-sm font-medium">
                Describe your image
                <Textarea
                  name="prompt"
                  required
                  minLength={4}
                  maxLength={3000}
                  placeholder="A premium SUV parked outside a modern showroom at night…"
                />
              </label>
              <div className="grid grid-cols-3 gap-2">
                <Select value={style} onValueChange={setStyle}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="REALISTIC">Realistic</SelectItem>
                    <SelectItem value="CINEMATIC">Cinematic</SelectItem>
                    <SelectItem value="PREMIUM">Premium</SelectItem>
                    <SelectItem value="MINIMAL">Minimal</SelectItem>
                  </SelectContent>
                </Select>
                <Select value={ratio} onValueChange={setRatio}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="1:1">1:1</SelectItem>
                    <SelectItem value="16:9">16:9</SelectItem>
                    <SelectItem value="9:16">9:16</SelectItem>
                  </SelectContent>
                </Select>
                <Select value={count} onValueChange={setCount}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="1">1 image</SelectItem>
                    <SelectItem value="2">2 images</SelectItem>
                    <SelectItem value="3">3 images</SelectItem>
                    <SelectItem value="4">4 images</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {count !== '1' ? (
                <p className="text-xs text-muted-foreground">
                  Each picture gets a different idea:{' '}
                  {variationIdeas.slice(0, Number(count)).join(', ')}.
                </p>
              ) : null}
              {brand.logo || brand.footer ? (
                <div className="flex flex-wrap gap-x-6 gap-y-2 rounded-lg border border-slate-200 bg-slate-50/60 px-3 py-2.5">
                  {brand.logo ? (
                    <label className="flex items-center gap-2 text-sm font-medium">
                      <Switch
                        checked={addLogo}
                        onCheckedChange={setAddLogo}
                        aria-label="Our logo"
                      />
                      Our logo
                    </label>
                  ) : null}
                  {brand.footer ? (
                    <label className="flex items-center gap-2 text-sm font-medium">
                      <Switch
                        checked={addFooter}
                        onCheckedChange={setAddFooter}
                        aria-label="Contact strip"
                      />
                      Contact strip
                    </label>
                  ) : null}
                </div>
              ) : null}
              <Button className="w-full" disabled={queue.isPending || !selected}>
                <Sparkles className="size-4" />
                {queue.isPending
                  ? 'Queueing…'
                  : `Generate ${count} image${count === '1' ? '' : 's'}`}
              </Button>
            </form>
          </CardContent>
        </Card>
        <Card className="shadow-none">
          <CardHeader>
            <CardTitle className="text-base">Your images</CardTitle>
            <CardDescription>Save one to the Asset Library, or use it in a post.</CardDescription>
          </CardHeader>
          <CardContent>
            {outputs.length === 0 ? (
              <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-slate-200 px-4 py-10 text-center">
                <Sparkles className="size-5 text-blue-600" />
                <p className="text-sm font-medium text-heading">No images yet</p>
                <p className="text-xs text-muted-foreground">
                  Describe a picture and press Generate. It shows here in about a minute.
                </p>
              </div>
            ) : null}
            <div className="grid grid-cols-2 gap-3">
              {outputs.map((output) => (
                <ResultTile
                  key={output.object_file_id}
                  objectFileId={output.object_file_id}
                  url={thumbnails.data?.[output.object_file_id] ?? null}
                  ordinal={output.ordinal}
                  idea={output.idea}
                  brandMissing={output.brand_note === 'NOT_ADDED'}
                  onPreview={() => image.mutate(output.object_file_id)}
                  onSave={() => setSavingAsset(output.object_file_id)}
                  onUseInPost={onUseInPost}
                />
              ))}
            </div>
            {image.data && (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={image.data.download_url}
                alt="Generated CRM creative"
                className="mt-4 max-h-[420px] w-full rounded-lg border object-contain"
              />
            )}
          </CardContent>
        </Card>
        {workspace.data.recent.length ? (
          <Card className="shadow-none min-w-0 xl:col-span-2">
            <CardHeader className="border-b">
              <CardTitle className="text-base">History</CardTitle>
              <CardDescription>What was asked for, newest first.</CardDescription>
            </CardHeader>
            <CardContent className="p-0">
              <ul className="divide-y divide-slate-100">
                {workspace.data.recent.map((item) => {
                  const first = item.outputs[0]?.object_file_id;
                  const url = first ? thumbnails.data?.[first] : null;
                  return (
                    <li key={item.id} className="flex items-start gap-3 px-4 py-3">
                      <div className="flex size-12 shrink-0 items-center justify-center overflow-hidden rounded-md border border-slate-200 bg-slate-50 text-slate-400">
                        {url ? (
                          // eslint-disable-next-line @next/next/no-img-element -- short-lived private link
                          <img src={url} alt="" className="size-full object-cover" />
                        ) : (
                          <Sparkles className="size-4" />
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="text-sm font-medium text-heading">
                            {templateNames[item.template_key] ??
                              item.template_key.charAt(0) +
                                item.template_key.slice(1).toLowerCase().replaceAll('_', ' ')}
                          </p>
                          <StatusBadge value={item.status} />
                          <span className="text-xs text-muted-foreground">
                            {new Intl.DateTimeFormat('en-IN', {
                              dateStyle: 'medium',
                              timeStyle: 'short',
                            }).format(new Date(item.created_at))}
                          </span>
                        </div>
                        <p
                          className="mt-0.5 line-clamp-1 text-xs text-muted-foreground"
                          title={item.prompt}
                        >
                          {item.prompt}
                        </p>
                        {item.safe_error_code ? (
                          <p className="mt-0.5 text-xs text-rose-700">
                            {imageFailureText(item.safe_error_code)}
                          </p>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </CardContent>
          </Card>
        ) : null}
      </div>
      {savingAsset && (
        <SaveAssetDialog objectFileId={savingAsset} onClose={() => setSavingAsset(null)} />
      )}
    </div>
  );
}

function ResultTile({
  objectFileId,
  url,
  ordinal,
  idea,
  brandMissing,
  onPreview,
  onSave,
  onUseInPost,
}: {
  objectFileId: string;
  url: string | null;
  ordinal: number;
  idea: string | null;
  brandMissing: boolean;
  onPreview: () => void;
  onSave: () => void;
  onUseInPost?: (assetId: string) => void;
}) {
  const use = useMutation({
    meta: { toast: false },
    mutationFn: () =>
      saveAiImageAsAsset({
        objectFileId,
        name: `AI image ${new Date().toLocaleDateString('en-IN')} #${ordinal}`,
        tags: ['ai'],
      }),
    onSuccess: (result) => onUseInPost?.(result.id),
    onError: () =>
      toast.add({
        type: 'error',
        title: 'Not added to a post',
        description: 'The image could not be saved to the library. Try again.',
      }),
  });
  return (
    <div className="overflow-hidden rounded-lg border bg-white">
      <button
        type="button"
        onClick={onPreview}
        className="grid aspect-square w-full place-items-center bg-muted text-xs text-muted-foreground"
        aria-label={`Preview image ${ordinal}`}
      >
        {url ? (
          // eslint-disable-next-line @next/next/no-img-element -- short-lived private link
          <img src={url} alt={`Generated image ${ordinal}`} className="size-full object-cover" />
        ) : (
          <ImagePlus className="size-5" />
        )}
      </button>
      {idea || brandMissing ? (
        <p className="px-2 pt-1.5 text-xs text-muted-foreground">
          {idea}
          {brandMissing ? (
            <span className="block text-amber-700">
              The logo could not be added. Ask your Manager to check the logo file.
            </span>
          ) : null}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-1 p-1.5">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 flex-1 px-2 text-xs"
          onClick={onSave}
        >
          Save to library
        </Button>
        {onUseInPost ? (
          <Button
            type="button"
            size="sm"
            className="h-7 flex-1 px-2 text-xs"
            disabled={use.isPending}
            onClick={() => use.mutate()}
          >
            Use in a post
          </Button>
        ) : null}
      </div>
    </div>
  );
}
