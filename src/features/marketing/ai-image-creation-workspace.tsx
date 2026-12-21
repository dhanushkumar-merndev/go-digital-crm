'use client';

import { useObjectImageUrls } from '@/lib/media-urls';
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
        title: 'Prompt guidance saved',
        description: 'It applies to the next image generated.',
      });
      void client.invalidateQueries({ queryKey: aiImagePromptSettingsKey });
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
        <CardTitle className="text-base">Prompt guidance</CardTitle>
        <CardDescription>
          Applied to every generation. The policy is added last, after the operator&apos;s own
          prompt, so a prompt cannot override it.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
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
            System prompt
            <Textarea
              name="system_prompt"
              rows={3}
              maxLength={4000}
              defaultValue={settings.data.system_prompt}
              placeholder="Produce a polished automobile-dealership marketing visual."
            />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            Poster guide
            <Textarea
              name="poster_guide"
              rows={3}
              maxLength={4000}
              defaultValue={settings.data.poster_guide}
              placeholder="Leave the upper third clear for a headline. Keep the vehicle centred."
            />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            Image policy
            <Textarea
              name="image_policy"
              rows={3}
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
  const thumbnails = useObjectImageUrls(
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
  const outputs = workspace.data.recent.flatMap((generation) => generation.outputs);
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
      ) : null}
      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_420px]">
        <Card className="shadow-none">
          <CardHeader>
            <CardTitle className="text-base">Create image</CardTitle>
            <CardDescription>
              Describe the picture you need. Images stay private to your dealership until you save
              one to the Asset Library or use it in a post.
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
              <label className="grid gap-1.5 text-sm font-medium">
                Provider connection
                <Select value={selected} onValueChange={setConnectionId}>
                  <SelectTrigger>
                    <SelectValue placeholder="Not connected; ask your admin" />
                  </SelectTrigger>
                  <SelectContent>
                    {connections.map((item) => (
                      <SelectItem key={item.id} value={item.id}>
                        {item.name} · {item.image_model}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </label>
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
                    <SelectItem value="4">4 images</SelectItem>
                  </SelectContent>
                </Select>
              </div>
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
            <CardTitle className="text-base">Preview & results</CardTitle>
            <CardDescription>
              Your newest images show here. Save one to the Asset Library, or use it in a post.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {outputs.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Finished images show here. Describe one and press Generate.
              </p>
            ) : null}
            <div className="grid grid-cols-2 gap-3">
              {outputs.map((output) => (
                <ResultTile
                  key={output.object_file_id}
                  objectFileId={output.object_file_id}
                  url={thumbnails.data?.[output.object_file_id] ?? null}
                  ordinal={output.ordinal}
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
        <Card className="shadow-none">
          <CardHeader>
            <CardTitle className="text-base">Recent generations</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {workspace.data.recent.length ? (
              workspace.data.recent.map((item) => (
                <div key={item.id} className="rounded-lg border p-3">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-sm font-medium">{item.template_key.replaceAll('_', ' ')}</p>
                    <StatusBadge value={item.status} />
                  </div>
                  <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">{item.prompt}</p>
                  {item.safe_error_code && (
                    <p className="mt-1 text-xs text-destructive">
                      {imageFailureText(item.safe_error_code)}
                    </p>
                  )}
                </div>
              ))
            ) : (
              <p className="text-sm text-muted-foreground">No generation requests yet.</p>
            )}
          </CardContent>
        </Card>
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
  onPreview,
  onSave,
  onUseInPost,
}: {
  objectFileId: string;
  url: string | null;
  ordinal: number;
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
