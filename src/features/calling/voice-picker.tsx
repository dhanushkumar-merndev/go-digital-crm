'use client';

import { Check, Loader2, Play, Square } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { voiceBlob, voiceErrorMessage } from './voice-api';
import type { KnowledgeBase, TtsModel, TtsVoice, VoiceOptions } from './voice-types';
import { inr, useVoice } from './use-voice';

const EACH_LANGUAGE = 'each-language';
const SERVER_DEFAULT = 'server-default';
const NO_KNOWLEDGE_BASE = 'none';

const languageNames: Record<string, string> = {
  'en-IN': 'English',
  'hi-IN': 'Hindi',
  'kn-IN': 'Kannada',
  'ta-IN': 'Tamil',
  'te-IN': 'Telugu',
  'ml-IN': 'Malayalam',
  'bn-IN': 'Bengali',
  'gu-IN': 'Gujarati',
  'mr-IN': 'Marathi',
  'pa-IN': 'Punjabi',
  'od-IN': 'Odia',
};

export interface VoiceChoice {
  tts_model?: string;
  voice?: string;
}

/** A voice that can speak every language the call may switch to. */
const speaksAll = (voice: TtsVoice, languages: string[]) =>
  languages.every((language) => voice.languages.includes(language));

/** The voice server's options, shared by the pickers below (one request, cached). */
export function useVoiceOptions() {
  return useVoice<VoiceOptions>('options');
}

/**
 * Plays one catalog sample at a time. The sample is the exact phone audio (8 kHz) the
 * voice server would send, fetched through the CRM bridge.
 */
function useSamplePlayer() {
  const audio = useRef<HTMLAudioElement | null>(null);
  const url = useRef<string | null>(null);
  const [playing, setPlaying] = useState<string | null>(null);
  const [loading, setLoading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const stop = () => {
    audio.current?.pause();
    audio.current = null;
    if (url.current) URL.revokeObjectURL(url.current);
    url.current = null;
    setPlaying(null);
  };
  useEffect(() => stop, []);

  const play = async (key: string, body: { model: string; voice: string; language: string }) => {
    if (playing === key) {
      stop();
      return;
    }
    stop();
    setError(null);
    setLoading(key);
    try {
      const blob = await voiceBlob('voices/preview', body);
      url.current = URL.createObjectURL(blob);
      const element = new Audio(url.current);
      audio.current = element;
      element.onended = stop;
      await element.play();
      setPlaying(key);
    } catch (problem) {
      setError(voiceErrorMessage(problem));
    } finally {
      setLoading(null);
    }
  };
  return { play, playing, loading, error };
}

/**
 * The AI agent's voice. "Each language's own voice" lets the voice server use its
 * default speaker per language; otherwise one model and one speaker who speaks every
 * language of the call, so the voice stays the same when the customer switches.
 */
export function VoicePicker({
  languages,
  defaultLanguage,
  value,
  onChange,
}: {
  languages: string[];
  defaultLanguage: string;
  value: VoiceChoice;
  onChange: (next: VoiceChoice) => void;
}) {
  const options = useVoiceOptions();
  const [search, setSearch] = useState('');
  const player = useSamplePlayer();

  const models = useMemo(
    () =>
      (options.data?.tts_catalog ?? []).filter((model) =>
        model.voices.some((voice) => speaksAll(voice, languages)),
      ),
    [options.data, languages],
  );
  const model: TtsModel | undefined = models.find((entry) => entry.model === value.tts_model);
  // Languages changed under a chosen voice: one that no longer speaks all of them would
  // answer in the wrong language, so fall back to each language's own voice.
  const chosen = options.data?.tts_catalog
    .find((entry) => entry.model === value.tts_model)
    ?.voices.find((voice) => voice.id === value.voice);
  const stale = Boolean(chosen && !speaksAll(chosen, languages));
  useEffect(() => {
    if (stale) onChange({});
  }, [stale, onChange]);

  const voices = useMemo(() => {
    if (!model) return [];
    const term = search.trim().toLowerCase();
    return model.voices.filter(
      (voice) =>
        speaksAll(voice, languages) &&
        (!term || `${voice.name} ${voice.style}`.toLowerCase().includes(term)),
    );
  }, [model, languages, search]);

  if (options.isPending) return <Skeleton className="h-10" />;
  if (options.isError)
    return (
      <p className="text-sm text-muted-foreground">
        Voices could not be loaded ({voiceErrorMessage(options.error)}). The call uses each
        language&apos;s own voice.
      </p>
    );

  const sampleLanguage = (voice: TtsVoice) =>
    voice.languages.includes(defaultLanguage)
      ? defaultLanguage
      : (languages.find((language) => voice.languages.includes(language)) ?? voice.languages[0]);
  const chosenMissing =
    model && value.voice && !model.voices.some((voice) => voice.id === value.voice);

  return (
    <div className="grid gap-2">
      <Select
        value={model?.model ?? EACH_LANGUAGE}
        onValueChange={(next) => {
          setSearch('');
          if (next === EACH_LANGUAGE) onChange({});
          else {
            const picked = models.find((entry) => entry.model === next);
            const first = picked?.voices.find((voice) => speaksAll(voice, languages));
            onChange({ tts_model: next, voice: first?.id });
          }
        }}
      >
        <SelectTrigger aria-label="Voice model">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={EACH_LANGUAGE}>Each language&apos;s own voice</SelectItem>
          {models.map((entry) => (
            <SelectItem key={entry.model} value={entry.model}>
              {entry.label} · {inr(entry.inr_per_1k_chars)} per 1,000 characters
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {!models.length && languages.length > 1 ? (
        <p className="text-xs text-muted-foreground">
          No single voice speaks all of{' '}
          {languages.map((language) => languageNames[language] ?? language).join(', ')}. Each
          language uses its own voice.
        </p>
      ) : null}
      {model ? (
        <div className="grid gap-2 rounded-lg border p-3">
          <p className="text-xs text-muted-foreground">{model.about}</p>
          <Input
            value={search}
            placeholder="Search voices"
            aria-label="Search voices"
            onChange={(event) => setSearch(event.target.value)}
          />
          {chosenMissing ? (
            <p className="text-xs text-destructive">
              The saved voice is no longer offered. Pick another.
            </p>
          ) : null}
          <ScrollArea className="h-56">
            <ul className="grid gap-1 pr-3">
              {voices.map((voice) => {
                const selected = voice.id === value.voice;
                const key = `${model.model}/${voice.id}`;
                return (
                  <li
                    key={voice.id}
                    className={cn(
                      'flex items-center gap-2 rounded-md border px-2 py-1.5',
                      selected && 'border-primary bg-primary/5',
                    )}
                  >
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      aria-label={
                        player.playing === key ? `Stop ${voice.name}` : `Play ${voice.name}`
                      }
                      disabled={player.loading !== null && player.loading !== key}
                      onClick={() =>
                        void player.play(key, {
                          model: model.model,
                          voice: voice.id,
                          language: sampleLanguage(voice),
                        })
                      }
                    >
                      {player.loading === key ? (
                        <Loader2 className="size-4 animate-spin" />
                      ) : player.playing === key ? (
                        <Square className="size-4" />
                      ) : (
                        <Play className="size-4" />
                      )}
                    </Button>
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                      aria-pressed={selected}
                      onClick={() => onChange({ tts_model: model.model, voice: voice.id })}
                    >
                      <span className="font-medium">{voice.name}</span>
                      {voice.style ? (
                        <span className="truncate text-xs text-muted-foreground">
                          {voice.style}
                        </span>
                      ) : null}
                      {model.retired.includes(voice.id) ? (
                        <Badge variant="secondary">Retired</Badge>
                      ) : null}
                    </button>
                    {selected ? <Check className="size-4 text-primary" /> : null}
                  </li>
                );
              })}
              {!voices.length ? (
                <li className="py-4 text-center text-sm text-muted-foreground">No voice found.</li>
              ) : null}
            </ul>
          </ScrollArea>
          {player.error ? <p className="text-xs text-destructive">{player.error}</p> : null}
        </div>
      ) : null}
    </div>
  );
}

/** The AI model that writes the agent's replies, with its typical cost per minute. */
export function AiModelSelect({
  value,
  onChange,
}: {
  value: string | undefined;
  onChange: (next: string | undefined) => void;
}) {
  const options = useVoiceOptions();
  if (options.isPending) return <Skeleton className="h-10" />;
  if (options.isError) return null;
  const models = options.data.models.filter((model) => model.kind === 'llm' && model.enabled);
  const fallback = options.data.model_defaults.llm;
  const label = (id: string) => models.find((model) => model.id === id)?.label ?? id;
  return (
    <Select
      value={value && models.some((model) => model.id === value) ? value : SERVER_DEFAULT}
      onValueChange={(next) => onChange(next === SERVER_DEFAULT ? undefined : next)}
    >
      <SelectTrigger aria-label="AI model">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={SERVER_DEFAULT}>Platform default ({label(fallback)})</SelectItem>
        {models.map((model) => (
          <SelectItem key={model.id} value={model.id}>
            {model.label} · {inr(model.per_min_low)}–{inr(model.per_min_high)} a minute
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** A knowledge base the agent may search during the call (prices, offers, timings). */
export function KnowledgeBaseSelect({
  value,
  onChange,
}: {
  value: string | undefined;
  onChange: (next: string | undefined) => void;
}) {
  const kbs = useVoice<{ knowledge_bases: KnowledgeBase[] }>('knowledge-bases');
  if (kbs.isPending) return <Skeleton className="h-10" />;
  if (kbs.isError) return null;
  const list = kbs.data.knowledge_bases;
  return (
    <div className="grid gap-1.5">
      <Select
        value={value && list.some((kb) => kb.id === value) ? value : NO_KNOWLEDGE_BASE}
        onValueChange={(next) => onChange(next === NO_KNOWLEDGE_BASE ? undefined : next)}
      >
        <SelectTrigger aria-label="Knowledge base">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={NO_KNOWLEDGE_BASE}>None</SelectItem>
          {list.map((kb) => (
            <SelectItem key={kb.id} value={kb.id}>
              {kb.name} · {kb.ready_documents} documents
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {!list.length ? (
        <Label className="text-xs font-normal text-muted-foreground">
          Add one under Calling → Knowledge.
        </Label>
      ) : null}
    </div>
  );
}
