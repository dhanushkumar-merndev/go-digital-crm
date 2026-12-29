'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import { Copy, ImageIcon, Sparkles, Video } from 'lucide-react';
import { useMemo, useState } from 'react';
import { StoredPicture } from '@/components/shared/stored-picture';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { Button } from '@/components/ui/button';
import { DatePickerInput } from '@/components/ui/date-picker-input';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { useObjectImageUrls } from '@/lib/media-urls';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  fetchComposerOptions,
  marketingErrorText,
  platformLabels,
  savePostGroup,
  writeCaptions,
  type CaptionResult,
  type ComposerOptions,
  type PostGroup,
} from './marketing-desk-api';
import { AssetPicker } from './asset-picker';
import { istDate, useInvalidateMarketing } from './marketing-desk-shared';

// The post editor (owner plan 2026-12-17): one post written once for up to six platforms, each
// with its own account and caption. The Executive's goes to the Manager; the Manager's goes out.

type PostDraft = { content: string; accountId: string };

export type ComposerSeed = {
  group?: PostGroup | null;
  date?: string;
  occasionId?: string | null;
  title?: string;
  /** Text to start every chosen platform with (from AI Studio). */
  content?: string;
  platforms?: string[];
  /** A picture to start with (AI Studio's "Use in a post"). */
  assetId?: string;
};

function splitTime(iso: string | null | undefined) {
  if (!iso) return { date: '', time: '' };
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(iso));
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? '';
  return {
    date: `${part('year')}-${part('month')}-${part('day')}`,
    time: `${part('hour')}:${part('minute')}`,
  };
}

export function PostComposer({
  seed,
  isLead,
  onClose,
  onSaved,
}: {
  seed: ComposerSeed;
  isLead: boolean;
  onClose: () => void;
  onSaved: (groupId: string) => void;
}) {
  const options = useQuery({
    queryKey: ['marketing-desk', 'composer-options'],
    queryFn: ({ signal }) => fetchComposerOptions(signal),
    retry: retryRpcRead,
  });
  return (
    <FormDialogShell
      options={options.data}
      loading={options.isPending}
      seed={seed}
      isLead={isLead}
      onClose={onClose}
      onSaved={onSaved}
    />
  );
}

function FormDialogShell({
  options,
  loading,
  seed,
  isLead,
  onClose,
  onSaved,
}: {
  options: ComposerOptions | undefined;
  loading: boolean;
  seed: ComposerSeed;
  isLead: boolean;
  onClose: () => void;
  onSaved: (groupId: string) => void;
}) {
  if (loading || !options)
    return (
      <FormDialog
        open
        onOpenChange={(open) => !open && onClose()}
        title="Post"
        size="xl"
        onSubmit={(event) => event.preventDefault()}
        submitDisabled
      >
        <Skeleton className="h-96 rounded-xl" />
      </FormDialog>
    );
  return (
    <ComposerForm
      options={options}
      seed={seed}
      isLead={isLead}
      onClose={onClose}
      onSaved={onSaved}
    />
  );
}

function ComposerForm({
  options,
  seed,
  isLead,
  onClose,
  onSaved,
}: {
  options: ComposerOptions;
  seed: ComposerSeed;
  isLead: boolean;
  onClose: () => void;
  onSaved: (groupId: string) => void;
}) {
  const group = seed.group ?? null;
  const occasion = options.occasions.find(
    (item) => item.id === (group?.occasion?.id ?? seed.occasionId),
  );
  const start = group?.scheduled_for
    ? splitTime(group.scheduled_for)
    : { date: seed.date ?? '', time: seed.date ? '10:00' : '' };
  const [title, setTitle] = useState(
    group?.title ?? seed.title ?? (occasion ? `${occasion.name} post` : ''),
  );
  const [branchId, setBranchId] = useState(group?.branch_id ?? options.branches[0]?.id ?? '');
  const [occasionId, setOccasionId] = useState(occasion?.id ?? '');
  const [assetId, setAssetId] = useState(group?.asset_id ?? seed.assetId ?? '');
  const [date, setDate] = useState(start.date);
  const [time, setTime] = useState(start.time);
  const [note, setNote] = useState('');
  const [drafts, setDrafts] = useState<Record<string, PostDraft>>(() => {
    const initial: Record<string, PostDraft> = {};
    for (const post of group?.posts ?? []) {
      if (post.status === 'CANCELLED') continue;
      initial[post.platform] = {
        content: post.content,
        accountId: post.connected_account_id ?? '',
      };
    }
    if (!group && seed.content) {
      for (const platform of seed.platforms ?? ['FACEBOOK']) {
        const option = options.platforms.find((item) => item.platform === platform);
        if (!option?.connections.length) continue;
        initial[platform] = { content: seed.content, accountId: option.connections[0].id };
      }
    }
    return initial;
  });
  const [active, setActive] = useState<string>(Object.keys(drafts)[0] ?? 'FACEBOOK');
  const [error, setError] = useState<string | null>(null);
  const [aiOpen, setAiOpen] = useState(false);
  const invalidate = useInvalidateMarketing();
  const chosen = options.platforms.filter((platform) => drafts[platform.platform]);
  const notConnected = options.platforms.filter(
    (platform) => platform.connections.length === 0 && !drafts[platform.platform],
  );
  // The tab being edited can be switched off; then edit the first platform still chosen.
  const shown = chosen.some((platform) => platform.platform === active)
    ? active
    : (chosen[0]?.platform ?? active);
  const asset = options.assets.find((item) => item.id === assetId);
  const isVideo = asset?.mime_type?.startsWith('video/') ?? false;
  const pictureUrls = useObjectImageUrls([asset && !isVideo ? asset.object_file_id : null]);
  const pictureUrl = asset && !isVideo ? (pictureUrls.data?.[asset.object_file_id] ?? null) : null;

  const toggle = (platform: string) => {
    setDrafts((current) => {
      const next = { ...current };
      if (next[platform]) delete next[platform];
      else {
        const connection = options.platforms.find((item) => item.platform === platform)
          ?.connections[0];
        const copyFrom = Object.values(current)[0]?.content ?? '';
        next[platform] = { content: copyFrom, accountId: connection?.id ?? '' };
      }
      return next;
    });
    setActive(platform);
  };

  const scheduledFor = date ? `${date}T${time || '10:00'}:00+05:30` : null;
  const save = useMutation({
    meta: { toast: false },
    mutationFn: (action: 'DRAFT' | 'SUBMIT') =>
      savePostGroup({
        groupId: group?.id ?? null,
        version: group?.version ?? null,
        action,
        requestId: crypto.randomUUID(),
        group: {
          title: title.trim(),
          branch_id: branchId || null,
          occasion_id: occasionId || null,
          asset_id: assetId || null,
          scheduled_for: scheduledFor,
          note: note.trim() || null,
          posts: chosen.map((platform) => ({
            platform: platform.platform,
            content: drafts[platform.platform].content.trim(),
            connected_account_id: drafts[platform.platform].accountId || null,
          })),
        },
      }),
    onSuccess: (result, action) => {
      toast.add({
        type: 'success',
        title:
          action === 'DRAFT'
            ? 'Draft saved'
            : result.status === 'PENDING_APPROVAL'
              ? 'Sent to the Manager for approval'
              : scheduledFor && new Date(scheduledFor) > new Date()
                ? 'Scheduled'
                : 'Publishing now',
      });
      invalidate();
      onSaved(result.id);
    },
    onError: (failure) => setError(marketingErrorText(failure)),
  });

  const tooLong = chosen.some(
    (platform) => drafts[platform.platform].content.trim().length > platform.limit,
  );
  const missing = chosen.some(
    (platform) => !drafts[platform.platform].content.trim() || !drafts[platform.platform].accountId,
  );
  // What stops it going out, in words, above the footer (docs/ui-standards.md).
  const problems = [
    title.trim().length < 2 ? 'Give it a title for the calendar.' : null,
    chosen.length === 0 ? 'Pick at least one platform.' : null,
    date && time.length !== 5 ? 'Pick a time for the day.' : null,
    ...chosen.flatMap((platform) => {
      const draft = drafts[platform.platform];
      const length = draft.content.trim().length;
      return [
        !draft.accountId ? `${platform.label}: pick the account it posts from.` : null,
        !length ? `${platform.label}: write the text.` : null,
        length > platform.limit
          ? `${platform.label}: the text is ${length - platform.limit} characters over ${platform.limit}.`
          : null,
        platform.media === 'IMAGE_REQUIRED' && (!asset || isVideo)
          ? `${platform.label} needs a picture.`
          : null,
        platform.media === 'VIDEO_REQUIRED' && !isVideo ? `${platform.label} needs a video.` : null,
      ];
    }),
  ].filter((item): item is string => Boolean(item));
  const ready =
    title.trim().length >= 2 && chosen.length > 0 && !tooLong && (!date || time.length === 5);
  const submitLabel = isLead
    ? scheduledFor && new Date(scheduledFor) > new Date()
      ? 'Schedule'
      : 'Publish now'
    : 'Send for approval';

  return (
    <>
      <FormDialog
        open
        onOpenChange={(open) => !open && onClose()}
        title={group ? `Edit · ${group.title}` : 'New post'}
        description={
          isLead
            ? 'Write it once, adjust each platform. It goes out at the time you pick.'
            : 'Write it once, adjust each platform. The Digital Marketing Manager approves it before it goes out.'
        }
        size="xl"
        submitLabel={submitLabel}
        pending={save.isPending}
        submitDisabled={!ready || missing || problems.length > 0}
        error={error}
        errorTitle="Not saved"
        footerExtra={
          <Button
            type="button"
            variant="outline"
            disabled={!ready || save.isPending}
            onClick={() => save.mutate('DRAFT')}
          >
            Save draft
          </Button>
        }
        onSubmit={(event) => {
          event.preventDefault();
          setError(null);
          save.mutate('SUBMIT');
        }}
      >
        {occasion && !group ? (
          <div className="rounded-lg border border-blue-200 bg-blue-50/70 px-3 py-2.5 text-sm text-blue-900">
            <p className="font-medium">
              For {occasion.name} · {occasion.date}
            </p>
            {occasion.idea ? <p className="mt-0.5 text-xs">Idea: {occasion.idea}</p> : null}
            <p className="mt-1 text-xs text-blue-800">
              Pick the platforms below, then press Write with AI for captions on this idea.
            </p>
          </div>
        ) : null}
        <FormDialogSection title="Post">
          <FormDialogField label="Title" required hint="For the calendar; customers never see it.">
            <Input
              value={title}
              maxLength={160}
              onChange={(event) => setTitle(event.target.value)}
              aria-label="Title"
            />
          </FormDialogField>
          <FormDialogField label="Branch" required>
            <Select value={branchId} onValueChange={(value) => setBranchId(String(value))}>
              <SelectTrigger className="w-full bg-white [&>span]:truncate" aria-label="Branch">
                <SelectValue placeholder="Pick" />
              </SelectTrigger>
              <SelectContent>
                {options.branches.map((branch) => (
                  <SelectItem key={branch.id} value={branch.id}>
                    {branch.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FormDialogField>
          <FormDialogField label="Day" optional hint="Empty: as soon as it is approved.">
            <DatePickerInput value={date} min={istDate()} onChange={setDate} aria-label="Day" />
          </FormDialogField>
          <FormDialogField label="Time (India)" optional>
            <Input
              type="time"
              value={time}
              onChange={(event) => setTime(event.target.value)}
              disabled={!date}
              aria-label="Time"
            />
          </FormDialogField>
          <FormDialogField label="Occasion" optional>
            <Select
              value={occasionId || 'none'}
              onValueChange={(value) => setOccasionId(value === 'none' ? '' : String(value))}
            >
              <SelectTrigger className="w-full bg-white [&>span]:truncate" aria-label="Occasion">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none">None</SelectItem>
                {options.occasions.map((item) => (
                  <SelectItem key={item.id} value={item.id}>
                    {item.name} · {item.date}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FormDialogField>
        </FormDialogSection>

        <FormDialogSection
          title="Picture or video"
          columns={1}
          description="From the Asset Library or AI Studio. Instagram needs a picture, YouTube a video."
        >
          <AssetPicker assets={options.assets} value={assetId} onChange={setAssetId} />
        </FormDialogSection>

        <FormDialogSection
          title="Platforms"
          columns={1}
          description="Pick where it goes. Each platform keeps its own text."
        >
          <div className="flex flex-wrap gap-1.5">
            {options.platforms
              .filter((platform) => platform.connections.length > 0 || drafts[platform.platform])
              .map((platform) => {
                const on = Boolean(drafts[platform.platform]);
                const connected = platform.connections.length > 0;
                return (
                  <button
                    key={platform.platform}
                    type="button"
                    aria-pressed={on}
                    disabled={!connected && !on}
                    title={connected ? undefined : 'Not connected; ask your admin.'}
                    onClick={() => toggle(platform.platform)}
                    className={cn(
                      'rounded-full border px-3 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40',
                      on
                        ? 'border-blue-300 bg-blue-50 text-blue-700'
                        : 'border-slate-200 bg-white text-heading-soft hover:bg-slate-50',
                    )}
                  >
                    {platform.label}
                    {!connected ? ' · not connected' : ''}
                  </button>
                );
              })}
          </div>
          {notConnected.length ? (
            <p className="text-xs text-muted-foreground">
              {notConnected.map((platform) => platform.label).join(', ')}{' '}
              {notConnected.length === 1 ? 'is' : 'are'} not connected. Ask your admin to connect{' '}
              {notConnected.length === 1 ? 'it' : 'them'} under Integrations.
            </p>
          ) : null}
          {chosen.length > 0 ? (
            <div className="rounded-lg border border-slate-200/90">
              <div
                className="flex gap-1 overflow-x-auto border-b px-2"
                role="tablist"
                aria-label="Platform text"
              >
                {chosen.map((platform) => (
                  <button
                    key={platform.platform}
                    type="button"
                    role="tab"
                    aria-selected={shown === platform.platform}
                    onClick={() => setActive(platform.platform)}
                    className={cn(
                      'border-b-2 px-3 py-2 text-xs font-medium',
                      shown === platform.platform
                        ? 'border-blue-600 text-blue-700'
                        : 'border-transparent text-heading-soft',
                    )}
                  >
                    {platform.label}
                  </button>
                ))}
                <span className="ml-auto flex items-center py-1">
                  <Button type="button" size="sm" variant="outline" onClick={() => setAiOpen(true)}>
                    <Sparkles className="size-3.5" />
                    Write with AI
                  </Button>
                </span>
              </div>
              {chosen
                .filter((platform) => platform.platform === shown)
                .map((platform) => {
                  const draft = drafts[platform.platform];
                  const length = draft.content.trim().length;
                  // Written once: offer this text to the other platforms still empty, never
                  // over text already adjusted for them.
                  const emptyOthers = chosen.filter(
                    (other) =>
                      other.platform !== platform.platform &&
                      !drafts[other.platform]?.content.trim(),
                  );
                  return (
                    <div
                      key={platform.platform}
                      className="grid items-start gap-3 p-3 md:grid-cols-[minmax(0,1fr)_280px]"
                    >
                      <div className="space-y-2">
                        <Select
                          value={draft.accountId || ''}
                          onValueChange={(value) =>
                            setDrafts((current) => ({
                              ...current,
                              [platform.platform]: { ...draft, accountId: String(value) },
                            }))
                          }
                        >
                          <SelectTrigger
                            className="h-8 w-full bg-white text-xs [&>span]:truncate"
                            aria-label={`${platform.label} account`}
                          >
                            <SelectValue placeholder="Post from" />
                          </SelectTrigger>
                          <SelectContent>
                            {platform.connections.map((connection) => (
                              <SelectItem key={connection.id} value={connection.id}>
                                {connection.display_name}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <Textarea
                          rows={8}
                          value={draft.content}
                          aria-label={`${platform.label} text`}
                          onChange={(event) =>
                            setDrafts((current) => ({
                              ...current,
                              [platform.platform]: { ...draft, content: event.target.value },
                            }))
                          }
                        />
                        {length > 0 && emptyOthers.length > 0 ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-7 text-xs"
                            onClick={() =>
                              setDrafts((current) => {
                                const next = { ...current };
                                for (const other of emptyOthers) {
                                  next[other.platform] = {
                                    ...current[other.platform],
                                    content: draft.content,
                                  };
                                }
                                return next;
                              })
                            }
                          >
                            <Copy className="size-3.5" />
                            Use this text on {emptyOthers.map((other) => other.label).join(', ')}
                          </Button>
                        ) : null}
                        <p
                          className={cn(
                            'text-right text-[11px] tabular-nums',
                            length > platform.limit ? 'text-rose-700' : 'text-muted-foreground',
                          )}
                        >
                          {length.toLocaleString('en-IN')} /{' '}
                          {platform.limit.toLocaleString('en-IN')}
                          {platform.media === 'IMAGE_REQUIRED' && (!asset || isVideo)
                            ? ' · needs a picture'
                            : ''}
                          {platform.media === 'VIDEO_REQUIRED' && !isVideo
                            ? ' · needs a video'
                            : ''}
                        </p>
                      </div>
                      <Preview
                        platform={platform.label}
                        text={draft.content}
                        media={asset ? (isVideo ? 'video' : 'image') : null}
                        pictureUrl={pictureUrl}
                      />
                    </div>
                  );
                })}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">Pick at least one platform.</p>
          )}
        </FormDialogSection>

        {problems.length ? (
          <div
            role="status"
            className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900"
          >
            <p className="font-semibold">Before it can go out</p>
            <ul className="mt-1 list-disc space-y-0.5 pl-4">
              {problems.map((problem) => (
                <li key={problem}>{problem}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {!isLead ? (
          <FormDialogSection title="Note for the Manager" columns={1}>
            <FormDialogField label="Note" optional>
              <Textarea
                value={note}
                maxLength={500}
                onChange={(event) => setNote(event.target.value)}
                aria-label="Note for the Manager"
              />
            </FormDialogField>
          </FormDialogSection>
        ) : null}
      </FormDialog>
      {aiOpen ? (
        <CaptionDialog
          title={title}
          occasion={options.occasions.find((item) => item.id === occasionId)?.name ?? ''}
          branch={options.branches.find((item) => item.id === branchId)?.name ?? ''}
          platforms={chosen.map((platform) => platform.platform)}
          onClose={() => setAiOpen(false)}
          onUse={(platform, text) => {
            setDrafts((current) =>
              current[platform]
                ? { ...current, [platform]: { ...current[platform], content: text } }
                : current,
            );
            setActive(platform);
          }}
        />
      ) : null}
    </>
  );
}

function Preview({
  platform,
  text,
  media,
  pictureUrl,
}: {
  platform: string;
  text: string;
  media: 'image' | 'video' | null;
  pictureUrl: string | null;
}) {
  return (
    <div
      className="rounded-lg border border-slate-200 bg-slate-50/60 p-3 md:sticky md:top-0"
      aria-label={`${platform} preview`}
    >
      <p className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
        {platform} preview
      </p>
      <div className="rounded-md border border-slate-200 bg-white p-2.5">
        {media === 'image' && pictureUrl ? (
          <StoredPicture
            src={pictureUrl}
            alt=""
            className="mb-2 max-h-48 w-full rounded object-cover"
          />
        ) : media ? (
          <div className="mb-2 grid h-28 place-items-center rounded bg-slate-100 text-slate-400">
            {media === 'video' ? <Video className="size-6" /> : <ImageIcon className="size-6" />}
          </div>
        ) : null}
        <p className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words text-xs text-heading">
          {text.trim() || 'Your text shows here.'}
        </p>
      </div>
    </div>
  );
}

/** AI captions for the chosen platforms: three options and hashtags each; a person picks. */
export function CaptionDialog({
  title,
  occasion,
  branch,
  platforms,
  onClose,
  onUse,
}: {
  title: string;
  occasion: string;
  branch: string;
  platforms: string[];
  onClose: () => void;
  onUse: (platform: string, text: string) => void;
}) {
  const [topic, setTopic] = useState(title);
  const [offer, setOffer] = useState('');
  const [model, setModel] = useState('');
  const [result, setResult] = useState<CaptionResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestId = useMemo(() => crypto.randomUUID(), []);
  const write = useMutation({
    meta: { toast: false },
    mutationFn: () =>
      writeCaptions(
        {
          mode: 'CAPTIONS',
          topic: topic.trim(),
          offer: offer.trim() || undefined,
          model: model.trim() || undefined,
          occasion: occasion || undefined,
          branch: branch || undefined,
          platforms,
        },
        `${requestId}`,
      ),
    onSuccess: (value) => {
      setResult(value);
      setError(null);
    },
    onError: (failure) => setError(marketingErrorText(failure)),
  });
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Write with AI"
      description="Three options per platform, from your words only. Costs 1 Credit; refunded if AI fails. Nothing is posted until you choose."
      size="lg"
      submitLabel={result ? 'Write again · 1 Credit' : 'Write · 1 Credit'}
      pending={write.isPending}
      submitDisabled={topic.trim().length < 3}
      error={error}
      errorTitle="Not written"
      onSubmit={(event) => {
        event.preventDefault();
        write.mutate();
      }}
    >
      <FormDialogSection title="What is it about">
        <FormDialogField label="Topic" required className="col-span-full">
          <Input
            value={topic}
            maxLength={300}
            onChange={(event) => setTopic(event.target.value)}
            aria-label="Topic"
          />
        </FormDialogField>
        <FormDialogField label="Car" optional>
          <Input
            value={model}
            maxLength={80}
            onChange={(event) => setModel(event.target.value)}
            aria-label="Car"
          />
        </FormDialogField>
        <FormDialogField label="Offer" optional hint="Only what is true; AI never invents prices.">
          <Input
            value={offer}
            maxLength={300}
            onChange={(event) => setOffer(event.target.value)}
            aria-label="Offer"
          />
        </FormDialogField>
      </FormDialogSection>
      {result?.mode === 'CAPTIONS' ? (
        <FormDialogSection title="Pick one" columns={1}>
          {result.captions.map((item) => (
            <div key={item.platform} className="space-y-1.5">
              <p className="text-xs font-semibold text-heading">
                {platformLabels[item.platform] ?? item.platform}
              </p>
              {item.options.map((option, index) => {
                const text = item.hashtags.length
                  ? `${option}\n\n${item.hashtags.join(' ')}`
                  : option;
                return (
                  <div
                    key={index}
                    className="flex items-start justify-between gap-3 rounded-md border border-slate-200 bg-white p-2.5"
                  >
                    <p className="whitespace-pre-wrap text-xs text-heading">{text}</p>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        onUse(item.platform, text);
                        toast.add({
                          type: 'success',
                          title: `Used for ${platformLabels[item.platform] ?? item.platform}`,
                        });
                      }}
                    >
                      Use
                    </Button>
                  </div>
                );
              })}
            </div>
          ))}
        </FormDialogSection>
      ) : null}
    </FormDialog>
  );
}
