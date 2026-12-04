'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PasswordInput } from '@/components/ui/password-input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { toast } from '@/components/ui/toast';
import { voiceErrorMessage, voiceSend } from './voice-api';
import type { ModelKind, VoiceModel } from './voice-types';
import { inr, useVoice, when } from './use-voice';

type KeyName = 'sarvam_api_key' | 'plivo_auth_id' | 'plivo_auth_token';

interface KeyStatus {
  name: KeyName;
  set: boolean;
  /** `settings` (saved here, encrypted) or `env` (server environment). */
  source: 'settings' | 'env' | null;
  in_env: boolean;
  last4: string | null;
  updated_by: string | null;
  updated_at: string | null;
}

interface Settings {
  usd_to_inr: number | null;
  plivo_usd_per_min: number | null;
  number_rental_inr_per_month: number | null;
  gst_percent: number | null;
  stt_inr_per_minute: number | null;
  llm: Record<string, unknown>;
  tts: Record<string, number>;
  stt_models: string[];
  enabled: Record<string, boolean>;
  defaults: Record<string, string>;
  updated_by: string | null;
}

interface Providers {
  /** False when the server has no SECRETS_KEY: keys can only come from its environment. */
  can_save: boolean;
  fake_mode: boolean;
  keys: KeyStatus[];
  sarvam_ready: boolean;
  plivo_ready: boolean;
  catalog: {
    models: VoiceModel[];
    defaults: Record<string, string>;
    /** Agents using each model, keyed `kind:id`. */
    used_by: Record<string, string[]>;
    rates: Record<
      | 'usd_to_inr'
      | 'plivo_usd_per_min'
      | 'number_rental_inr_per_month'
      | 'gst_percent'
      | 'stt_inr_per_minute',
      number
    >;
    settings: Settings;
  };
}

interface EstimateSide {
  stt: number;
  llm: number;
  tts: number;
  phone: number;
  cost: number;
  fee: number;
  gst: number;
  total: number;
}

interface Estimate {
  mins: number;
  source: 'calls' | 'typical';
  from_calls: number;
  low: EstimateSide;
  high: EstimateSide;
}

const keyLabel: Record<KeyName, string> = {
  sarvam_api_key: 'Sarvam API key',
  plivo_auth_id: 'Plivo Auth ID',
  plivo_auth_token: 'Plivo Auth Token',
};

const kindLabel: Record<ModelKind, string> = {
  stt: 'Speech to text',
  llm: 'AI model',
  tts: 'Voice',
};

const rateFields: { key: keyof Providers['catalog']['rates']; label: string }[] = [
  { key: 'usd_to_inr', label: '₹ per US dollar' },
  { key: 'plivo_usd_per_min', label: 'Plivo USD a minute' },
  { key: 'number_rental_inr_per_month', label: 'Number rent ₹ a month' },
  { key: 'gst_percent', label: 'GST %' },
  { key: 'stt_inr_per_minute', label: 'Speech to text ₹ a minute' },
];

const PATH = 'admin/providers';

function useProvidersWrite() {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: ['voice', PATH] });
    void queryClient.invalidateQueries({ queryKey: ['voice', 'options'] });
  };
}

/** Keys go in and never come out: only whether one is set, where from and its last 4. */
function Keys({ data }: { data: Providers }) {
  const refresh = useProvidersWrite();
  const [typed, setTyped] = useState<Partial<Record<KeyName, string>>>({});
  const [tested, setTested] = useState<Record<string, { ok: boolean; message: string }>>({});
  const filled = Object.fromEntries(
    Object.entries(typed).filter(([, value]) => value && value.trim()),
  ) as Partial<Record<KeyName, string>>;

  const save = useMutation({
    meta: { toast: false },
    mutationFn: () => voiceSend('PUT', `${PATH}/keys`, filled),
    onSuccess: () => {
      setTyped({});
      refresh();
      toast.add({ type: 'success', title: 'Keys saved and in use' });
    },
    onError: (error) =>
      toast.add({ type: 'error', title: 'Not saved', description: voiceErrorMessage(error) }),
  });
  const forget = useMutation({
    meta: { toast: false },
    mutationFn: (name: KeyName) => voiceSend('DELETE', `${PATH}/keys/${name}`),
    onSuccess: () => {
      refresh();
      toast.add({ type: 'success', title: 'Saved key removed' });
    },
    onError: (error) =>
      toast.add({ type: 'error', title: 'Not removed', description: voiceErrorMessage(error) }),
  });
  const test = useMutation({
    meta: { toast: false },
    mutationFn: (provider: 'sarvam' | 'plivo') =>
      voiceSend<{ ok: boolean; message: string }>('POST', `${PATH}/test`, {
        provider,
        ...(provider === 'sarvam'
          ? { sarvam_api_key: filled.sarvam_api_key }
          : { plivo_auth_id: filled.plivo_auth_id, plivo_auth_token: filled.plivo_auth_token }),
      }),
    onSuccess: (result, provider) => setTested((now) => ({ ...now, [provider]: result })),
    onError: (error, provider) =>
      setTested((now) => ({
        ...now,
        [provider]: { ok: false, message: voiceErrorMessage(error) },
      })),
  });

  return (
    <SectionCard
      title="Provider keys"
      description="Sarvam (speech and AI) and Plivo (phone line). A saved key is encrypted on the calling server and is never shown again."
    >
      <div className="grid gap-3">
        <div className="flex flex-wrap gap-2 text-xs">
          <Badge variant={data.sarvam_ready ? 'success' : 'destructive'}>
            Sarvam {data.sarvam_ready ? 'ready' : 'not set'}
          </Badge>
          <Badge variant={data.plivo_ready ? 'success' : 'destructive'}>
            Plivo {data.plivo_ready ? 'ready' : 'not set'}
          </Badge>
          {data.fake_mode ? <Badge variant="warning">Test providers (no real calls)</Badge> : null}
        </div>
        {!data.can_save ? (
          <Alert>
            <AlertDescription>
              Keys cannot be saved here until the calling server has its encryption key
              (VOICE_SECRETS_KEY). Until then keys come from the server&apos;s settings file.
            </AlertDescription>
          </Alert>
        ) : null}
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Key</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Replace with</TableHead>
              <TableHead className="w-24" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.keys.map((key) => (
              <TableRow key={key.name}>
                <TableCell className="font-medium">{keyLabel[key.name] ?? key.name}</TableCell>
                <TableCell>
                  {key.set ? (
                    <div className="grid gap-0.5">
                      <span>
                        {key.last4 ? `••••${key.last4}` : '••••••••'}{' '}
                        <span className="text-xs text-muted-foreground">
                          {key.source === 'settings' ? 'saved here' : 'server settings'}
                        </span>
                      </span>
                      {key.updated_at ? (
                        <span className="text-xs text-muted-foreground">
                          {key.updated_by ?? 'Someone'}, {when(key.updated_at)}
                        </span>
                      ) : null}
                    </div>
                  ) : (
                    <Badge variant="secondary">Not set</Badge>
                  )}
                </TableCell>
                <TableCell>
                  <PasswordInput
                    aria-label={`New ${keyLabel[key.name]}`}
                    autoComplete="off"
                    disabled={!data.can_save}
                    value={typed[key.name] ?? ''}
                    onChange={(event) =>
                      setTyped((now) => ({ ...now, [key.name]: event.target.value }))
                    }
                  />
                </TableCell>
                <TableCell>
                  {key.source === 'settings' ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={forget.isPending}
                      title={key.in_env ? 'The server settings value applies again' : undefined}
                      onClick={() => forget.mutate(key.name)}
                    >
                      Remove
                    </Button>
                  ) : null}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            disabled={!data.can_save || !Object.keys(filled).length || save.isPending}
            onClick={() => save.mutate()}
          >
            Save keys
          </Button>
          {(['sarvam', 'plivo'] as const).map((provider) => (
            <Button
              key={provider}
              variant="outline"
              disabled={test.isPending}
              onClick={() => test.mutate(provider)}
            >
              Test {provider === 'sarvam' ? 'Sarvam' : 'Plivo'}
            </Button>
          ))}
        </div>
        {Object.entries(tested).map(([provider, result]) => (
          <p
            key={provider}
            className={result.ok ? 'text-sm text-emerald-700' : 'text-sm text-destructive'}
          >
            {provider === 'sarvam' ? 'Sarvam' : 'Plivo'}: {result.message}
          </p>
        ))}
        <p className="text-xs text-muted-foreground">
          A test checks the typed key, or the one in use, without spending anything.
        </p>
      </div>
    </SectionCard>
  );
}

/** Model on/off, the defaults new calls use, and the rates that price estimates. */
function ModelsAndRates({ data }: { data: Providers }) {
  const refresh = useProvidersWrite();
  const [draft, setDraft] = useState<Settings | null>(null);
  const settings = draft ?? data.catalog.settings;
  const { models, defaults, used_by: usedBy, rates } = data.catalog;
  const isOn = (model: VoiceModel) =>
    settings.enabled[`${model.kind}:${model.id}`] ?? model.enabled;
  const defaultOf = (kind: string) => settings.defaults[kind] ?? defaults[kind];

  const save = useMutation({
    meta: { toast: false },
    mutationFn: () => voiceSend('PUT', `${PATH}/settings`, settings),
    onSuccess: () => {
      setDraft(null);
      refresh();
      toast.add({ type: 'success', title: 'Saved. New calls use these settings.' });
    },
    onError: (error) =>
      toast.add({ type: 'error', title: 'Not saved', description: voiceErrorMessage(error) }),
  });

  return (
    <SectionCard
      title="Models and prices"
      description={`Which models agents may use and what they cost. Changes apply to calls that start after saving.${settings.updated_by ? ` Last saved by ${settings.updated_by}.` : ''}`}
    >
      <div className="grid gap-5">
        {(['stt', 'llm', 'tts'] as const).map((kind) => {
          const list = models.filter((model) => model.kind === kind);
          if (!list.length) return null;
          return (
            <div key={kind} className="grid gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-medium">{kindLabel[kind]}</h3>
                <div className="flex items-center gap-2">
                  <Label className="text-xs text-muted-foreground">Default</Label>
                  <Select
                    value={defaultOf(kind)}
                    onValueChange={(value) =>
                      setDraft({ ...settings, defaults: { ...settings.defaults, [kind]: value } })
                    }
                  >
                    <SelectTrigger className="h-8 w-56" aria-label={`Default ${kindLabel[kind]}`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {list.filter(isOn).map((model) => (
                        <SelectItem key={model.id} value={model.id}>
                          {model.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Model</TableHead>
                    <TableHead className="text-right">A minute of a call</TableHead>
                    <TableHead className="text-right">Agents using it</TableHead>
                    <TableHead className="w-20 text-right">On</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {list.map((model) => {
                    const key = `${model.kind}:${model.id}`;
                    const isDefault = defaultOf(kind) === model.id;
                    return (
                      <TableRow key={key}>
                        <TableCell>
                          <div className="font-medium">
                            {model.label} {isDefault ? <Badge variant="info">Default</Badge> : null}
                          </div>
                          <div className="text-xs text-muted-foreground">{model.note}</div>
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {inr(model.per_min_low)}–{inr(model.per_min_high)}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {usedBy[key]?.length ?? 0}
                        </TableCell>
                        <TableCell className="text-right">
                          <Switch
                            aria-label={`${model.label} on`}
                            checked={isOn(model)}
                            disabled={isDefault && isOn(model)}
                            onCheckedChange={(on) =>
                              setDraft({ ...settings, enabled: { ...settings.enabled, [key]: on } })
                            }
                          />
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          );
        })}
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5 sm:max-lg:[&>*:last-child:nth-child(odd)]:col-span-2">
          {rateFields.map((field) => (
            <div key={field.key} className="grid gap-1.5">
              <Label htmlFor={`rate-${field.key}`}>{field.label}</Label>
              <Input
                id={`rate-${field.key}`}
                type="number"
                step="any"
                min={0}
                placeholder={String(rates[field.key])}
                value={settings[field.key] ?? ''}
                onChange={(event) => {
                  const raw = event.target.value;
                  const value = raw === '' ? null : Number(raw);
                  if (value !== null && (!Number.isFinite(value) || value < 0)) return;
                  setDraft({ ...settings, [field.key]: value });
                }}
              />
            </div>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">
          An empty rate uses the server&apos;s default (shown greyed).
        </p>
        <div className="flex gap-2">
          <Button disabled={draft === null || save.isPending} onClick={() => save.mutate()}>
            Save models and prices
          </Button>
          {draft ? (
            <Button variant="outline" onClick={() => setDraft(null)}>
              Undo changes
            </Button>
          ) : null}
        </div>
      </div>
    </SectionCard>
  );
}

/** What a call of a given length costs with chosen models, low to high, GST included. */
function CostEstimate({ data }: { data: Providers }) {
  const [mins, setMins] = useState('3');
  const [picked, setPicked] = useState<Partial<Record<ModelKind, string>>>({});
  const minutes = Number(mins);
  const valid = Number.isFinite(minutes) && minutes > 0 && minutes <= 120;
  const query = new URLSearchParams({ mins: String(valid ? minutes : 3) });
  for (const [kind, id] of Object.entries(picked)) if (id) query.set(kind, id);
  const estimate = useVoice<Estimate>(valid ? `${PATH}/estimate?${query.toString()}` : null);
  return (
    <SectionCard
      title="Cost of a call"
      description="Provider cost plus the platform fee and GST, from real calls where there are enough."
    >
      <div className="grid gap-3">
        <div className="grid gap-3 sm:grid-cols-4">
          <div className="grid gap-1.5">
            <Label htmlFor="estimate-mins">Minutes</Label>
            <Input
              id="estimate-mins"
              type="number"
              min={0.5}
              max={120}
              step={0.5}
              value={mins}
              onChange={(event) => setMins(event.target.value)}
            />
          </div>
          {(['stt', 'llm', 'tts'] as const).map((kind) => (
            <div key={kind} className="grid gap-1.5">
              <Label>{kindLabel[kind]}</Label>
              <Select
                value={picked[kind] ?? 'default'}
                onValueChange={(value) =>
                  setPicked((now) => ({ ...now, [kind]: value === 'default' ? undefined : value }))
                }
              >
                <SelectTrigger aria-label={`${kindLabel[kind]} for the estimate`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="default">Default</SelectItem>
                  {data.catalog.models
                    .filter((model) => model.kind === kind)
                    .map((model) => (
                      <SelectItem key={model.id} value={model.id}>
                        {model.label}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </div>
          ))}
        </div>
        {!valid ? (
          <p className="text-xs text-destructive">Between 0.5 and 120 minutes.</p>
        ) : estimate.isPending ? (
          <Skeleton className="h-16" />
        ) : estimate.isError ? (
          <p className="text-sm text-destructive">{voiceErrorMessage(estimate.error)}</p>
        ) : (
          <div className="grid gap-1 text-sm">
            <p className="text-lg font-semibold tabular-nums">
              {inr(estimate.data.low.total)} – {inr(estimate.data.high.total)}
            </p>
            <p className="text-xs text-muted-foreground">
              Speech {inr(estimate.data.high.stt)} · AI {inr(estimate.data.high.llm)} · Voice{' '}
              {inr(estimate.data.high.tts)} · Phone {inr(estimate.data.high.phone)} · Fee{' '}
              {inr(estimate.data.high.fee)} · GST {inr(estimate.data.high.gst)} (high end).{' '}
              {estimate.data.source === 'calls'
                ? `From ${estimate.data.from_calls} recent calls.`
                : 'Typical call; no recent calls to learn from.'}
            </p>
          </div>
        )}
      </div>
    </SectionCard>
  );
}

/** Super Admin → Calling → Providers. */
export function ProvidersWorkspace() {
  const providers = useVoice<Providers>(PATH);
  if (providers.isPending) return <Skeleton className="h-64" />;
  if (providers.isError)
    return (
      <ErrorState
        title="The calling server did not answer"
        reference="GDM-VOICE-PROVIDERS"
        onRetry={() => void providers.refetch()}
      />
    );
  return (
    <div className="space-y-5">
      <Keys data={providers.data} />
      <ModelsAndRates data={providers.data} />
      <CostEstimate data={providers.data} />
    </div>
  );
}
