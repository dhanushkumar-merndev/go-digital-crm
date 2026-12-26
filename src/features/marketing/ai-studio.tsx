'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import { CalendarPlus, Copy, Sparkles } from 'lucide-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { FormDialogField } from '@/components/shared/form-dialog';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toast';
import type { PageSpec } from '@/lib/domain';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import { AiImageCreationWorkspace } from './ai-image-creation-workspace';
import {
  fetchComposerOptions,
  marketingErrorText,
  platformLabels,
  platforms,
  writeCaptions,
  type CaptionResult,
} from './marketing-desk-api';
import { istDate } from './marketing-desk-shared';
import { PostComposer, type ComposerSeed } from './post-composer';

// AI Studio (owner plan 2026-12-17): posters (the existing image tool) and, new, captions with
// hashtags per platform and a week of post ideas. Each run costs 1 Credit, refunded when AI fails.
// Nothing is posted until a person picks it and plans it on the calendar.

type StudioTab = 'images' | 'captions';

export function AiStudio({ spec, isLead }: { spec: PageSpec; isLead: boolean }) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [tab, setTab] = useState<StudioTab>(
    searchParams.get('tab') === 'captions' ? 'captions' : 'images',
  );
  const [imagePost, setImagePost] = useState<ComposerSeed | null>(null);
  const role = pathname.split('/')[1] ?? '';
  const change = (next: StudioTab) => {
    setTab(next);
    const params = new URLSearchParams(searchParams.toString());
    params.set('tab', next);
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  };
  const tabs = (
    <UnderlineTabs
      ariaLabel="AI Studio"
      tabs={[
        { value: 'images' as const, label: 'Images' },
        { value: 'captions' as const, label: 'Captions & ideas' },
      ]}
      value={tab}
      onValueChange={change}
    />
  );
  if (tab === 'images')
    return (
      <>
        <AiImageCreationWorkspace
          spec={spec}
          tabs={tabs}
          onUseInPost={(assetId) => setImagePost({ date: istDate(1), title: 'Post', assetId })}
        />
        {imagePost ? (
          <PostComposer
            seed={imagePost}
            isLead={isLead}
            onClose={() => setImagePost(null)}
            onSaved={(groupId) => {
              setImagePost(null);
              router.push(`/${role}/content-planner?group=${groupId}`);
            }}
          />
        ) : null}
      </>
    );
  return (
    <PageShell>
      <PageHeader spec={{ ...spec, primaryAction: undefined }} />
      {tabs}
      <CaptionsPanel isLead={isLead} />
    </PageShell>
  );
}

function CaptionsPanel({ isLead }: { isLead: boolean }) {
  const options = useQuery({
    queryKey: ['marketing-desk', 'composer-options'],
    queryFn: ({ signal }) => fetchComposerOptions(signal),
    retry: retryRpcRead,
  });
  const [mode, setMode] = useState<'CAPTIONS' | 'IDEAS'>('CAPTIONS');
  const [topic, setTopic] = useState('');
  const [model, setModel] = useState('');
  const [offer, setOffer] = useState('');
  const [chosen, setChosen] = useState<string[]>(['FACEBOOK', 'INSTAGRAM']);
  const [result, setResult] = useState<CaptionResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [composer, setComposer] = useState<ComposerSeed | null>(null);
  const write = useMutation({
    meta: { toast: false },
    mutationFn: () =>
      writeCaptions(
        {
          mode,
          topic: topic.trim() || undefined,
          model: model.trim() || undefined,
          offer: offer.trim() || undefined,
          week_of: mode === 'IDEAS' ? istDate() : undefined,
          platforms: chosen,
        },
        crypto.randomUUID(),
      ),
    onSuccess: (value) => {
      setResult(value);
      setError(null);
    },
    onError: (failure) => setError(marketingErrorText(failure)),
  });
  const ready = chosen.length > 0 && (mode === 'IDEAS' || topic.trim().length >= 3);
  const copy = (text: string) => {
    void navigator.clipboard.writeText(text);
    toast.add({ type: 'success', title: 'Copied' });
  };
  return (
    <div className="grid gap-4 xl:grid-cols-12">
      <SectionCard
        title="What should AI write?"
        description="From your words and the cars you sell; it never invents prices or offers. 1 Credit a run, refunded if AI fails."
        className="min-w-0 xl:col-span-4"
      >
        <div className="space-y-3">
          <div
            className="flex rounded-md border border-slate-200 bg-white p-0.5"
            role="tablist"
            aria-label="What to write"
          >
            {(['CAPTIONS', 'IDEAS'] as const).map((value) => (
              <button
                key={value}
                type="button"
                role="tab"
                aria-selected={mode === value}
                onClick={() => setMode(value)}
                className={cn(
                  'flex-1 rounded px-2.5 py-1 text-xs font-medium',
                  mode === value ? 'bg-blue-50 text-blue-700' : 'text-heading-soft',
                )}
              >
                {value === 'CAPTIONS' ? 'Captions for a post' : 'Ideas for the week'}
              </button>
            ))}
          </div>
          <FormDialogField label="Topic" required={mode === 'CAPTIONS'} optional={mode === 'IDEAS'}>
            <Input
              value={topic}
              maxLength={300}
              placeholder="e.g. Nexon festive offer this weekend"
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
          <FormDialogField label="Offer" optional hint="Only what is true.">
            <Input
              value={offer}
              maxLength={300}
              onChange={(event) => setOffer(event.target.value)}
              aria-label="Offer"
            />
          </FormDialogField>
          <div className="space-y-1.5">
            <p className="text-[11px] font-medium text-label">Platforms</p>
            <div className="flex flex-wrap gap-1.5">
              {platforms.map((platform) => {
                const on = chosen.includes(platform);
                return (
                  <button
                    key={platform}
                    type="button"
                    aria-pressed={on}
                    onClick={() =>
                      setChosen(
                        on ? chosen.filter((item) => item !== platform) : [...chosen, platform],
                      )
                    }
                    className={cn(
                      'rounded-full border px-2.5 py-0.5 text-[11px] font-medium',
                      on
                        ? 'border-blue-300 bg-blue-50 text-blue-700'
                        : 'border-slate-200 bg-white text-heading-soft',
                    )}
                  >
                    {platformLabels[platform]}
                  </button>
                );
              })}
            </div>
          </div>
          {error ? (
            <p className="rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-800">{error}</p>
          ) : null}
          <Button
            className="w-full"
            disabled={!ready || write.isPending}
            onClick={() => write.mutate()}
          >
            <Sparkles className="size-4" />
            {write.isPending ? 'Writing…' : `Write · 1 Credit`}
          </Button>
        </div>
      </SectionCard>
      <SectionCard
        title={result?.mode === 'IDEAS' ? 'Ideas for the week' : 'Captions'}
        className="min-w-0 xl:col-span-8"
      >
        {!result ? (
          <EmptyState
            bare
            title="Nothing written yet"
            description="Say what the post is about and press Write."
          />
        ) : result.mode === 'CAPTIONS' ? (
          <div className="space-y-4">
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
                      <p className="whitespace-pre-wrap text-sm text-heading">{text}</p>
                      <span className="flex shrink-0 gap-1">
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => copy(text)}
                          aria-label="Copy"
                        >
                          <Copy className="size-3.5" />
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!options.data}
                          onClick={() =>
                            setComposer({
                              date: istDate(1),
                              title: topic.trim() || 'Post',
                              content: text,
                              platforms: [item.platform],
                            })
                          }
                        >
                          <CalendarPlus className="size-3.5" />
                          Use in a post
                        </Button>
                      </span>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        ) : (
          <ul className="divide-y divide-slate-100">
            {result.ideas.map((idea, index) => (
              <li key={index} className="flex items-start justify-between gap-3 py-2.5">
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-heading">
                    {idea.day ? `${idea.day} · ` : ''}
                    {idea.title}
                  </span>
                  {idea.caption ? (
                    <span className="block whitespace-pre-wrap text-xs text-heading-soft">
                      {idea.caption}
                    </span>
                  ) : null}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    setComposer({
                      date: istDate(index + 1),
                      title: idea.title,
                      content: idea.caption || undefined,
                      platforms: chosen,
                    })
                  }
                >
                  <CalendarPlus className="size-3.5" />
                  Plan this
                </Button>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>
      {composer ? (
        <PostComposer
          seed={composer}
          isLead={isLead}
          onClose={() => setComposer(null)}
          onSaved={() => {
            setComposer(null);
            toast.add({ type: 'success', title: 'On the Content Planner' });
          }}
        />
      ) : null}
    </div>
  );
}
