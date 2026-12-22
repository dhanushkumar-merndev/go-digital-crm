'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FileText, ImagePlus, Loader2, RotateCcw, Sparkles, X } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { FormDialogField } from '@/components/shared/form-dialog';
import { ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { useObjectImageUrls } from '@/lib/media-urls';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import { aiImagePromptSettingsKey } from './ai-image-creation-api';
import { PromptSettingsCard } from './ai-image-creation-workspace';
import {
  applyBrandGuide,
  brandKitKey,
  dismissBrandGuide,
  fetchBrandKit,
  logoPositions,
  logoSizes,
  readBrandGuide,
  restoreGuidance,
  saveBrandKit,
  uploadBrandImage,
  type BrandGuide,
  type BrandKitData,
  type BrandKitForm,
} from './brand-kit-api';
import { marketingErrorText } from './marketing-desk-api';
import { useMarketingAction } from './marketing-desk-shared';

// Settings → AI brand kit (owner plan 2026-12-22). The Manager uploads the brand guideline once; AI
// reads it and proposes the guidance; nothing changes until "Use this". The real logo and the contact
// strip are placed on every finished picture by the server, so AI never draws them.

const positionLabels: Record<(typeof logoPositions)[number], string> = {
  TOP_LEFT: 'Top left',
  TOP_RIGHT: 'Top right',
  BOTTOM_LEFT: 'Bottom left',
  BOTTOM_RIGHT: 'Bottom right',
};
const sizeLabels: Record<(typeof logoSizes)[number], string> = {
  SMALL: 'Small',
  MEDIUM: 'Medium',
  LARGE: 'Large',
};
const guidanceFields = [
  { key: 'system_prompt', label: 'How pictures should look (system prompt)' },
  { key: 'poster_guide', label: 'Poster layout' },
  { key: 'image_policy', label: 'Never show' },
] as const;

/** Why the guideline was not read, in words. Credits always come back. */
function readingFailureText(code: string | null) {
  if (code === 'BRAND_GUIDE_NOT_A_GUIDELINE')
    return 'This PDF does not describe how your brand should look. Upload the brand or design guideline.';
  if (code === 'BRAND_GUIDE_REFUSED')
    return 'The AI could not open this PDF. Try a smaller PDF without a password.';
  if (code === 'AI_PROVIDER_OUT_OF_CREDIT')
    return 'The AI provider account needs balance or billing. Ask your admin.';
  if (code === 'INSUFFICIENT_CREDITS') return 'Your dealership has no Credits left.';
  if (code === 'AI_FEATURE_DISABLED') return 'Your dealership has turned AI images off.';
  if (code?.startsWith('AI_CONNECTION') || code?.startsWith('AI_TEXT_MODEL'))
    return 'The AI connection needs your admin.';
  return 'The AI could not read it just now. Try again in a few minutes.';
}

export function BrandKit() {
  const kit = useQuery({
    queryKey: brandKitKey,
    queryFn: ({ signal }) => fetchBrandKit(signal),
    retry: retryRpcRead,
    refetchInterval: (query) =>
      ['QUEUED', 'RUNNING'].includes(query.state.data?.guide?.status ?? '') ? 5_000 : false,
  });
  if (kit.isError && !kit.data)
    return (
      <ErrorState
        title="The brand kit could not be loaded"
        reference="GDM-AI-BRAND-KIT"
        onRetry={() => void kit.refetch()}
        retrying={kit.isFetching}
      />
    );
  if (!kit.data) return <Skeleton className="h-96 rounded-xl" />;
  return (
    <div className="space-y-4">
      <GuidelineCard data={kit.data} />
      <LogoCard key={kit.data.kit.version} data={kit.data} />
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_380px]">
        <PromptSettingsCard />
        <VersionsCard versions={kit.data.versions} />
      </div>
    </div>
  );
}

function FileButton({
  accept,
  multiple,
  disabled,
  onFiles,
  children,
}: {
  accept: string;
  multiple?: boolean;
  disabled?: boolean;
  onFiles: (files: File[]) => void;
  children: ReactNode;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        accept={accept}
        multiple={multiple}
        className="hidden"
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          event.target.value = '';
          if (files.length) onFiles(files);
        }}
      />
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={disabled}
        onClick={() => input.current?.click()}
      >
        {children}
      </Button>
    </>
  );
}

// ------------------------------------------------------------------ the guideline PDF
function GuidelineCard({ data }: { data: BrandKitData }) {
  const [pdf, setPdf] = useState<File | null>(null);
  const [samples, setSamples] = useState<File[]>([]);
  const read = useMarketingAction(readBrandGuide, 'Reading your guideline', () => {
    setPdf(null);
    setSamples([]);
  });
  const guide = data.guide;
  const reading = guide?.status === 'QUEUED' || guide?.status === 'RUNNING';
  return (
    <SectionCard
      title="Brand guideline"
      description="Upload your brand PDF once. AI reads it and writes the guidance; you check it before it is used."
    >
      <div className="space-y-4">
        {reading ? (
          <div className="flex items-center gap-3 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3">
            <Loader2 className="size-4 shrink-0 animate-spin text-blue-700" />
            <div className="min-w-0 text-sm">
              <p className="truncate font-medium text-blue-900">
                Reading {guide.file_name ?? 'your guideline'}
              </p>
              <p className="text-xs text-blue-800">
                Takes one to three minutes. You can leave this page and come back.
              </p>
            </div>
          </div>
        ) : null}
        {guide?.status === 'ERROR' ? <ReadingFailed guide={guide} /> : null}
        {guide?.status === 'READY' ? (
          <Proposal key={guide.id} guide={guide} current={data.guidance} />
        ) : null}
        {!reading && guide?.status !== 'READY' ? (
          <>
            <div className="grid gap-3 md:grid-cols-2">
              <div className="rounded-lg border border-dashed border-slate-300 p-4">
                <p className="text-sm font-medium text-heading">Guideline PDF</p>
                <p className="mb-3 mt-0.5 text-xs text-muted-foreground">
                  Colours, fonts, layout and what is not allowed. Up to 20 MB.
                </p>
                {pdf ? (
                  <FileChip name={pdf.name} onRemove={() => setPdf(null)} />
                ) : (
                  <FileButton accept="application/pdf" onFiles={([file]) => setPdf(file ?? null)}>
                    <FileText className="size-3.5" />
                    Choose PDF
                  </FileButton>
                )}
              </div>
              <div className="rounded-lg border border-dashed border-slate-300 p-4">
                <p className="text-sm font-medium text-heading">Sample posters (optional)</p>
                <p className="mb-3 mt-0.5 text-xs text-muted-foreground">
                  Up to 4 posters you like, so AI sees your style.
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  {samples.map((file, index) => (
                    <FileChip
                      key={`${file.name}-${index}`}
                      name={file.name}
                      onRemove={() => setSamples((all) => all.filter((_, at) => at !== index))}
                    />
                  ))}
                  {samples.length < 4 ? (
                    <FileButton
                      accept="image/png,image/jpeg,image/webp"
                      multiple
                      onFiles={(files) => setSamples((all) => [...all, ...files].slice(0, 4))}
                    >
                      <ImagePlus className="size-3.5" />
                      Add
                    </FileButton>
                  ) : null}
                </div>
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-3">
              <span className="text-xs text-muted-foreground">
                {data.can_read
                  ? `${data.reading_credits} Credits a reading, returned if it fails.`
                  : 'Ask your admin to connect OpenRouter or Google AI with a text model first.'}
              </span>
              <Button
                disabled={!pdf || !data.can_read || read.isPending}
                onClick={() => pdf && read.mutate({ pdf, samples, requestId: crypto.randomUUID() })}
              >
                <Sparkles className="size-4" />
                {read.isPending ? 'Uploading…' : 'Read with AI'}
              </Button>
            </div>
          </>
        ) : null}
      </div>
    </SectionCard>
  );
}

function FileChip({ name, onRemove }: { name: string; onRemove: () => void }) {
  return (
    <span className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2 py-1 text-xs">
      <span className="truncate">{name}</span>
      <button type="button" aria-label={`Remove ${name}`} onClick={onRemove}>
        <X className="size-3.5 text-muted-foreground" />
      </button>
    </span>
  );
}

function ReadingFailed({ guide }: { guide: BrandGuide }) {
  const close = useMarketingAction(dismissBrandGuide, 'Closed');
  return (
    <div className="flex items-start justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
      <div>
        <p className="font-medium">{guide.file_name ?? 'The guideline'} was not read</p>
        <p className="text-xs">
          {readingFailureText(guide.safe_error_code)} Your Credits were not used.
        </p>
      </div>
      <Button
        size="sm"
        variant="ghost"
        disabled={close.isPending}
        onClick={() => close.mutate(guide.id)}
      >
        Close
      </Button>
    </div>
  );
}

function Proposal({ guide, current }: { guide: BrandGuide; current: BrandKitData['guidance'] }) {
  const client = useQueryClient();
  const [form, setForm] = useState({
    system_prompt: guide.system_prompt,
    poster_guide: guide.poster_guide,
    image_policy: guide.image_policy,
  });
  const use = useMarketingAction(applyBrandGuide, 'Every new image now follows it', () => {
    void client.invalidateQueries({ queryKey: aiImagePromptSettingsKey });
  });
  const dismiss = useMarketingAction(dismissBrandGuide, 'Closed; nothing was changed');
  const busy = use.isPending || dismiss.isPending;
  const { summary } = guide;
  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm">
        <p className="font-medium text-emerald-900">
          {guide.file_name ?? 'Your guideline'} was read. Check it, then use it.
        </p>
        <p className="text-xs text-emerald-800">Nothing has changed yet.</p>
      </div>
      <dl className="grid gap-x-6 gap-y-3 text-sm md:grid-cols-2">
        {summary.colors.length ? (
          <Fact label="Colours">
            <span className="flex flex-wrap gap-2">
              {summary.colors.map((color) => (
                <span
                  key={`${color.name}-${color.hex}`}
                  className="inline-flex items-center gap-1.5 text-xs"
                >
                  <span
                    className="size-4 rounded border border-slate-300"
                    style={{ backgroundColor: color.hex }}
                  />
                  {color.name || color.hex}
                </span>
              ))}
            </span>
          </Fact>
        ) : null}
        {summary.fonts.length ? <Fact label="Fonts">{summary.fonts.join(', ')}</Fact> : null}
        {summary.tone ? <Fact label="Tone">{summary.tone}</Fact> : null}
        {summary.logo_rules ? <Fact label="Logo">{summary.logo_rules}</Fact> : null}
        {summary.do.length ? <Fact label="Do">{summary.do.join(' · ')}</Fact> : null}
        {summary.avoid.length ? <Fact label="Avoid">{summary.avoid.join(' · ')}</Fact> : null}
      </dl>
      {guidanceFields.map((field) => (
        <div key={field.key} className="grid gap-3 lg:grid-cols-2">
          <div>
            <p className="mb-1.5 text-xs font-medium text-muted-foreground">{field.label}: now</p>
            <div className="h-40 overflow-y-auto whitespace-pre-wrap rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-heading-soft">
              {current[field.key] || 'Nothing written yet'}
            </div>
          </div>
          <label className="block">
            <span className="mb-1.5 block text-xs font-medium text-heading">
              {field.label}: new
            </span>
            <Textarea
              className="h-40 resize-none"
              maxLength={4000}
              value={form[field.key]}
              onChange={(event) => setForm((all) => ({ ...all, [field.key]: event.target.value }))}
            />
          </label>
        </div>
      ))}
      <div className="flex justify-end gap-2">
        <Button variant="outline" disabled={busy} onClick={() => dismiss.mutate(guide.id)}>
          Don&apos;t use
        </Button>
        <Button
          disabled={busy || !form.system_prompt.trim()}
          onClick={() => use.mutate({ id: guide.id, ...form })}
        >
          {use.isPending ? 'Saving…' : 'Use this'}
        </Button>
      </div>
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 text-heading">{children}</dd>
    </div>
  );
}

// ------------------------------------------------------------------ logo and contact strip
function LogoCard({ data }: { data: BrandKitData }) {
  const { version, ...saved } = data.kit;
  const [form, setForm] = useState<BrandKitForm>(saved);
  const [dark, setDark] = useState(false);
  const urls = useObjectImageUrls([form.logo_object_file_id, form.logo_on_dark_object_file_id]);
  const save = useMarketingAction(saveBrandKit, 'Logo and contact strip saved');
  const set = <Key extends keyof BrandKitForm>(key: Key, value: BrandKitForm[Key]) =>
    setForm((current) => ({ ...current, [key]: value }));
  const changed = (Object.keys(form) as Array<keyof BrandKitForm>).some(
    (key) => form[key] !== saved[key],
  );
  const preferred = dark
    ? (form.logo_on_dark_object_file_id ?? form.logo_object_file_id)
    : (form.logo_object_file_id ?? form.logo_on_dark_object_file_id);
  const validColor = /^#[0-9a-f]{6}$/i.test(form.footer_color);
  return (
    <SectionCard
      title="Logo and contact strip"
      description="Your real files, placed on every finished picture. AI never draws them. Free."
    >
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div className="space-y-5">
          <div className="grid gap-3 sm:grid-cols-2">
            <LogoSlot
              label="Logo for light pictures"
              hint="Your normal logo. A PNG without background looks best."
              url={form.logo_object_file_id ? urls.data?.[form.logo_object_file_id] : undefined}
              filled={Boolean(form.logo_object_file_id)}
              onChange={(value) => set('logo_object_file_id', value)}
            />
            <LogoSlot
              label="Logo for dark pictures"
              hint="Usually the white version. Optional."
              dark
              url={
                form.logo_on_dark_object_file_id
                  ? urls.data?.[form.logo_on_dark_object_file_id]
                  : undefined
              }
              filled={Boolean(form.logo_on_dark_object_file_id)}
              onChange={(value) => set('logo_on_dark_object_file_id', value)}
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <FormDialogField label="Corner">
              <Select
                value={form.logo_position}
                onValueChange={(value) =>
                  set('logo_position', value as BrandKitForm['logo_position'])
                }
              >
                <SelectTrigger aria-label="Corner">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {logoPositions.map((value) => (
                    <SelectItem key={value} value={value}>
                      {positionLabels[value]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormDialogField>
            <FormDialogField label="Size">
              <Select
                value={form.logo_size}
                onValueChange={(value) => set('logo_size', value as BrandKitForm['logo_size'])}
              >
                <SelectTrigger aria-label="Size">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {logoSizes.map((value) => (
                    <SelectItem key={value} value={value}>
                      {sizeLabels[value]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormDialogField>
          </div>
          <label className="flex items-center gap-3">
            <Switch
              checked={form.footer_enabled}
              onCheckedChange={(value) => set('footer_enabled', value)}
              aria-label="Contact strip"
            />
            <span>
              <span className="block text-sm font-medium text-heading">Contact strip</span>
              <span className="block text-xs text-muted-foreground">
                Name, address and phone along the bottom.
              </span>
            </span>
          </label>
          {form.footer_enabled ? (
            <div className="grid gap-4 sm:grid-cols-2">
              <FormDialogField label="Name">
                <Input
                  aria-label="Name"
                  maxLength={80}
                  value={form.footer_name}
                  onChange={(event) => set('footer_name', event.target.value)}
                />
              </FormDialogField>
              <FormDialogField label="Phone">
                <Input
                  aria-label="Phone"
                  maxLength={40}
                  value={form.footer_phone}
                  onChange={(event) => set('footer_phone', event.target.value)}
                />
              </FormDialogField>
              <FormDialogField label="Address">
                <Input
                  aria-label="Address"
                  maxLength={120}
                  value={form.footer_address}
                  onChange={(event) => set('footer_address', event.target.value)}
                />
              </FormDialogField>
              <FormDialogField label="Strip colour">
                <span className="flex gap-2">
                  <input
                    type="color"
                    aria-label="Pick the strip colour"
                    className="h-9 w-12 shrink-0 cursor-pointer rounded-md border border-slate-200 bg-white p-1"
                    value={validColor ? form.footer_color : '#0f172a'}
                    onChange={(event) => set('footer_color', event.target.value)}
                  />
                  <Input
                    aria-label="Strip colour"
                    maxLength={7}
                    value={form.footer_color}
                    onChange={(event) => set('footer_color', event.target.value)}
                  />
                </span>
              </FormDialogField>
            </div>
          ) : null}
        </div>
        <div>
          <div className="mb-2 flex items-center justify-between">
            <p className="text-xs font-medium text-muted-foreground">Preview</p>
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              Dark picture
              <Switch checked={dark} onCheckedChange={setDark} aria-label="Dark picture" />
            </label>
          </div>
          <BrandPreview
            form={form}
            dark={dark}
            logoUrl={preferred ? urls.data?.[preferred] : undefined}
          />
        </div>
      </div>
      <div className="-mx-4 -mb-4 mt-5 flex items-center justify-end gap-3 border-t border-slate-100 px-4 py-3">
        {changed ? <span className="text-xs text-amber-700">Not saved yet</span> : null}
        <Button
          variant="outline"
          disabled={!changed || save.isPending}
          onClick={() => setForm(saved)}
        >
          Undo changes
        </Button>
        <Button
          disabled={!changed || !validColor || save.isPending}
          onClick={() => save.mutate({ kit: form, version })}
        >
          {save.isPending ? 'Saving…' : 'Save'}
        </Button>
      </div>
    </SectionCard>
  );
}

function LogoSlot({
  label,
  hint,
  dark,
  url,
  filled,
  onChange,
}: {
  label: string;
  hint: string;
  dark?: boolean;
  url?: string;
  filled: boolean;
  onChange: (id: string | null) => void;
}) {
  const [uploading, setUploading] = useState(false);
  const upload = async (file: File) => {
    setUploading(true);
    try {
      onChange(await uploadBrandImage(file));
    } catch (error) {
      toast.add({
        type: 'error',
        title: 'Logo not uploaded',
        description: marketingErrorText(error),
      });
    } finally {
      setUploading(false);
    }
  };
  return (
    <div className="rounded-lg border border-slate-200 p-3">
      <p className="text-sm font-medium text-heading">{label}</p>
      <p className="text-xs text-muted-foreground">{hint}</p>
      <div
        className={cn(
          'my-3 flex h-24 items-center justify-center rounded-md border border-slate-200 p-3',
          dark ? 'bg-slate-900 text-slate-400' : 'bg-white text-slate-400',
        )}
      >
        {url ? (
          // eslint-disable-next-line @next/next/no-img-element -- short-lived private link
          <img src={url} alt={label} className="size-full object-contain" />
        ) : (
          <span className="text-xs">{filled ? 'Loading…' : 'No logo yet'}</span>
        )}
      </div>
      <div className="flex gap-2">
        <FileButton
          accept="image/png,image/jpeg,image/webp"
          disabled={uploading}
          onFiles={([file]) => file && void upload(file)}
        >
          {uploading ? 'Uploading…' : filled ? 'Replace' : 'Upload'}
        </FileButton>
        {filled ? (
          <Button type="button" size="sm" variant="ghost" onClick={() => onChange(null)}>
            Remove
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** The same shares of the picture the server uses (crm-worker brand_image.rs). */
const previewShare = { SMALL: 18, MEDIUM: 26, LARGE: 34 };

function BrandPreview({
  form,
  dark,
  logoUrl,
}: {
  form: BrandKitForm;
  dark: boolean;
  logoUrl?: string;
}) {
  const share = previewShare[form.logo_size];
  const bottom = form.logo_position.startsWith('BOTTOM');
  const left = form.logo_position.endsWith('LEFT');
  const hex = /^#[0-9a-f]{6}$/i.test(form.footer_color) ? form.footer_color : '#0f172a';
  const [r = 0, g = 0, b = 0] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
  const lightStrip = (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.6;
  return (
    <div
      className={cn(
        'relative aspect-square w-full overflow-hidden rounded-lg border border-slate-200',
        dark ? 'bg-slate-800' : 'bg-slate-100',
      )}
    >
      <span
        className={cn(
          'absolute inset-0 grid place-items-center text-xs',
          dark ? 'text-slate-500' : 'text-slate-400',
        )}
      >
        Your picture
      </span>
      {logoUrl ? (
        // eslint-disable-next-line @next/next/no-img-element -- short-lived private link
        <img
          src={logoUrl}
          alt="Logo on the picture"
          className="absolute object-contain"
          style={{
            width: `${share}%`,
            height: `${share * 0.6}%`,
            objectPosition: `${left ? 'left' : 'right'} ${bottom ? 'bottom' : 'top'}`,
            [left ? 'left' : 'right']: '4.5%',
            [bottom ? 'bottom' : 'top']: bottom && form.footer_enabled ? '13.5%' : '4.5%',
          }}
        />
      ) : null}
      {form.footer_enabled ? (
        <div
          className={cn(
            'absolute inset-x-0 bottom-0 flex h-[9%] items-center justify-between gap-2 px-[4%]',
            lightStrip ? 'text-slate-900' : 'text-white',
          )}
          style={{ backgroundColor: hex }}
        >
          <span className="min-w-0 leading-tight">
            <span className="block truncate text-[9px] font-bold">{form.footer_name}</span>
            <span className="block truncate text-[6px] font-bold">{form.footer_address}</span>
          </span>
          <span className="shrink-0 text-[9px] font-bold">{form.footer_phone}</span>
        </div>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------ earlier guidance
const sourceLabels = {
  MANUAL: 'Written by hand',
  BRAND_GUIDE: 'From your guideline',
  RESTORED: 'Put back',
};

function VersionsCard({ versions }: { versions: BrandKitData['versions'] }) {
  const client = useQueryClient();
  const restore = useMarketingAction(restoreGuidance, 'Put back in use', () => {
    void client.invalidateQueries({ queryKey: aiImagePromptSettingsKey });
  });
  return (
    <SectionCard title="Earlier guidance" description="The last ten; put any of them back" flush>
      {versions.length === 0 ? (
        <p className="px-4 py-8 text-center text-xs text-muted-foreground">
          Nothing yet. Each change you save is kept here.
        </p>
      ) : (
        <ul className="divide-y divide-slate-100">
          {versions.map((item, index) => (
            <li key={item.id} className="flex items-start justify-between gap-3 px-4 py-3">
              <div className="min-w-0">
                <p className="text-sm font-medium text-heading">{sourceLabels[item.source]}</p>
                <p className="text-xs text-muted-foreground">
                  {new Date(item.created_at).toLocaleString('en-IN', {
                    dateStyle: 'medium',
                    timeStyle: 'short',
                    timeZone: 'Asia/Kolkata',
                  })}
                  {item.created_by ? ` · ${item.created_by}` : ''}
                </p>
                <p
                  className="mt-1 line-clamp-2 text-xs text-heading-soft"
                  title={item.system_prompt}
                >
                  {item.system_prompt || 'Empty'}
                </p>
              </div>
              {index === 0 ? (
                <Badge variant="success" className="shrink-0 rounded">
                  In use
                </Badge>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  className="shrink-0"
                  disabled={restore.isPending}
                  onClick={() => restore.mutate(item.id)}
                >
                  <RotateCcw className="size-3.5" />
                  Put back
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}
