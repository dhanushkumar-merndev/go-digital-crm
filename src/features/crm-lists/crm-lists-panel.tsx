'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, Plus, X } from 'lucide-react';
import { ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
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
import { toast } from '@/components/ui/toast';
import {
  callOutcomesKey,
  saveCallOutcomes,
  standardOutcomes,
  useCallOutcomesQuery,
  type CallOutcome,
  type StandardOutcome,
} from '@/features/calls/call-outcomes-api';
import { platformErrorText } from '@/features/platform/reason-dialog';
import { formatDateTime } from '@/lib/format';
import {
  crmListsKey,
  fetchLeadSourceSettings,
  leadSourceSettingsKey,
  saveCrmList,
  setLeadSourceActive,
  useCrmListsQuery,
  type CrmListKey,
} from './crm-lists-api';

const errors = {
  INVALID_LIST: 'Keep 1 to 40 different entries, each 3 to 60 characters.',
  LIST_CHANGED: 'Someone else changed this list. Reload the page and try again.',
  INVALID_LEAD_SOURCE: 'This source cannot be switched off.',
  ALL_BRANCHES_REQUIRED: 'Only an all-branches admin can change this.',
  PERMISSION_DENIED: 'You do not have permission to change this.',
};

function ListEditor({
  listKey,
  title,
  description,
  saved,
  version,
}: {
  listKey: CrmListKey;
  title: string;
  description: string;
  saved: string[];
  version: number;
}) {
  const client = useQueryClient();
  const [options, setOptions] = useState(saved);
  const [adding, setAdding] = useState('');
  const save = useMutation({
    meta: { toast: false },
    mutationFn: () => saveCrmList(listKey, options, version),
    onSuccess: () => {
      toast.add({ type: 'success', title: `${title} saved` });
      void client.invalidateQueries({ queryKey: crmListsKey });
    },
    onError: (error) => toast.add({ type: 'error', title: platformErrorText(error, errors) }),
  });
  const entry = adding.trim();
  const canAdd =
    entry.length >= 3 && !options.some((option) => option.toLowerCase() === entry.toLowerCase());
  const move = (index: number, by: number) => {
    const next = [...options];
    [next[index], next[index + by]] = [next[index + by]!, next[index]!];
    setOptions(next);
  };
  const changed = options.join('\n') !== saved.join('\n');
  return (
    <SectionCard title={title} description={description}>
      <ul className="divide-y rounded-lg border text-sm">
        {options.map((option, index) => (
          <li key={option} className="flex items-center gap-1 py-1 pl-3 pr-1">
            <span className="min-w-0 flex-1 truncate">{option}</span>
            <Button
              size="icon"
              variant="ghost"
              className="size-8"
              aria-label={`Move ${option} up`}
              disabled={index === 0}
              onClick={() => move(index, -1)}
            >
              <ArrowUp className="size-4" />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              className="size-8"
              aria-label={`Move ${option} down`}
              disabled={index === options.length - 1}
              onClick={() => move(index, 1)}
            >
              <ArrowDown className="size-4" />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              className="size-8 text-red-600"
              aria-label={`Remove ${option}`}
              disabled={options.length === 1}
              onClick={() => setOptions(options.filter((item) => item !== option))}
            >
              <X className="size-4" />
            </Button>
          </li>
        ))}
      </ul>
      <form
        className="mt-3 flex gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (!canAdd) return;
          setOptions([...options, entry]);
          setAdding('');
        }}
      >
        <Input
          aria-label={`Add to ${title}`}
          placeholder="Add a reason"
          maxLength={60}
          value={adding}
          onChange={(event) => setAdding(event.target.value)}
        />
        <Button type="submit" variant="outline" disabled={!canAdd || options.length >= 40}>
          <Plus className="size-4" /> Add
        </Button>
      </form>
      <div className="mt-4 flex items-center gap-2">
        <Button disabled={!changed || save.isPending} onClick={() => save.mutate()}>
          {save.isPending ? 'Saving…' : 'Save list'}
        </Button>
        {changed ? (
          <Button variant="ghost" onClick={() => setOptions(saved)}>
            Undo changes
          </Button>
        ) : null}
      </div>
    </SectionCard>
  );
}

function CallOutcomesCard({ saved, version }: { saved: CallOutcome[]; version: number }) {
  const client = useQueryClient();
  const [options, setOptions] = useState(saved);
  const [adding, setAdding] = useState('');
  const save = useMutation({
    meta: { toast: false },
    mutationFn: () => saveCallOutcomes(options, version),
    onSuccess: () => {
      toast.add({ type: 'success', title: 'Call outcomes saved' });
      void client.invalidateQueries({ queryKey: callOutcomesKey });
    },
    onError: (error) =>
      toast.add({
        type: 'error',
        title: platformErrorText(error, {
          ...errors,
          INVALID_LIST: 'Keep 1 to 30 different outcomes, each 2 to 60 characters.',
        }),
      }),
  });
  const entry = adding.trim();
  const canAdd =
    entry.length >= 2 &&
    options.length < 30 &&
    !options.some((option) => option.label.toLowerCase() === entry.toLowerCase());
  const connected = options.some((option) => option.counts_as === 'CONNECTED');
  const changed = JSON.stringify(options) !== JSON.stringify(saved);
  const move = (index: number) => {
    const next = [...options];
    [next[index - 1], next[index]] = [next[index]!, next[index - 1]!];
    setOptions(next);
  };
  return (
    <SectionCard
      title="Call outcomes"
      description="Picked after a call. Each one counts as a standard result, so call reports and connection rates stay right."
    >
      <ul className="divide-y rounded-lg border text-sm">
        {options.map((option, index) => (
          <li key={option.label} className="flex flex-wrap items-center gap-2 py-1.5 pl-3 pr-1">
            <span className="min-w-40 flex-1 break-words">{option.label}</span>
            <span className="text-xs text-muted-foreground">counts as</span>
            <Select
              value={option.counts_as}
              onValueChange={(next) =>
                setOptions(
                  options.map((item) =>
                    item === option ? { ...item, counts_as: next as StandardOutcome } : item,
                  ),
                )
              }
            >
              <SelectTrigger className="h-8 w-44" aria-label={`${option.label} counts as`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {standardOutcomes.map((standard) => (
                  <SelectItem key={standard.value} value={standard.value}>
                    {standard.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              size="icon"
              variant="ghost"
              className="size-8"
              aria-label={`Move ${option.label} up`}
              disabled={index === 0}
              onClick={() => move(index)}
            >
              <ArrowUp className="size-4" />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              className="size-8 text-red-600"
              aria-label={`Remove ${option.label}`}
              disabled={options.length === 1}
              onClick={() => setOptions(options.filter((item) => item !== option))}
            >
              <X className="size-4" />
            </Button>
          </li>
        ))}
      </ul>
      <form
        className="mt-3 flex gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (!canAdd) return;
          setOptions([...options, { label: entry, counts_as: 'CONNECTED' }]);
          setAdding('');
        }}
      >
        <Input
          aria-label="Add a call outcome"
          placeholder="Add an outcome, like Interested, send price"
          maxLength={60}
          value={adding}
          onChange={(event) => setAdding(event.target.value)}
        />
        <Button type="submit" variant="outline" disabled={!canAdd}>
          <Plus className="size-4" /> Add
        </Button>
      </form>
      {!connected ? (
        <p role="alert" className="mt-3 text-sm text-destructive">
          At least one outcome has to count as Connected.
        </p>
      ) : null}
      <div className="mt-4 flex items-center gap-2">
        <Button disabled={!changed || !connected || save.isPending} onClick={() => save.mutate()}>
          {save.isPending ? 'Saving…' : 'Save list'}
        </Button>
        {changed ? (
          <Button variant="ghost" onClick={() => setOptions(saved)}>
            Undo changes
          </Button>
        ) : null}
      </div>
    </SectionCard>
  );
}

function LeadSourcesCard() {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: leadSourceSettingsKey,
    queryFn: ({ signal }) => fetchLeadSourceSettings(signal),
  });
  const toggle = useMutation({
    meta: { toast: false },
    mutationFn: (input: { source: string; active: boolean }) =>
      setLeadSourceActive(input.source, input.active),
    onError: (error) => toast.add({ type: 'error', title: platformErrorText(error, errors) }),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: leadSourceSettingsKey });
      void client.invalidateQueries({ queryKey: crmListsKey });
    },
  });
  return (
    <SectionCard
      title="Lead sources"
      description="A source that is off cannot be picked when someone adds a lead. Leads from a connected app are always saved."
      flush
    >
      {query.isPending ? (
        <Skeleton className="m-4 h-64" />
      ) : query.isError ? (
        <ErrorState
          title="Lead sources could not be loaded"
          description="Try again in a moment."
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : (
        <ul className="divide-y text-sm">
          {query.data.map((row) => (
            <li key={row.source} className="flex flex-wrap items-center gap-3 px-4 py-2.5">
              <Switch
                aria-label={`${row.source} on`}
                checked={row.active}
                disabled={row.source === 'Manual' || toggle.isPending}
                onCheckedChange={(active) => toggle.mutate({ source: row.source, active })}
              />
              <span className="w-36 font-medium">{row.source}</span>
              <span className="min-w-0 flex-1 text-muted-foreground">
                {row.leads_30_days
                  ? `${row.leads_30_days.toLocaleString('en-IN')} ${row.leads_30_days === 1 ? 'lead' : 'leads'} in 30 days, last on ${formatDateTime(row.last_lead_at)}`
                  : 'No leads in 30 days'}
                {!row.active && row.from_connection_30_days ? (
                  <span className="block text-amber-700">
                    A connected app still sends leads from it, and they are saved. To stop them,
                    remove the connection in Integrations.
                  </span>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}

/** CRM Configuration, Reasons & sources: the lists people pick from. */
export function CrmListsPanel() {
  const query = useCrmListsQuery();
  const outcomes = useCallOutcomesQuery().data;
  if (query.isPending) return <Skeleton className="h-96 w-full" />;
  if (query.isError)
    return (
      <ErrorState
        title="The lists could not be loaded"
        description="Try again in a moment."
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );
  const { LOST_REASONS: lost, FOLLOWUP_REASONS: followup } = query.data.lists;
  return (
    <div className="grid items-start gap-5 xl:grid-cols-2">
      <ListEditor
        key={`lost-${lost.version}`}
        listKey="LOST_REASONS"
        title="Lost reasons"
        description="Asked when a lead is marked Lost. Old leads keep the reason they have."
        saved={lost.options}
        version={lost.version}
      />
      <ListEditor
        key={`followup-${followup.version}`}
        listKey="FOLLOWUP_REASONS"
        title="Follow-up reasons"
        description="Asked when a follow-up is set, on the website and in the mobile app."
        saved={followup.options}
        version={followup.version}
      />
      {outcomes ? (
        <div className="min-w-0 xl:col-span-2">
          <CallOutcomesCard
            key={`outcomes-${outcomes.version}`}
            saved={outcomes.options}
            version={outcomes.version}
          />
        </div>
      ) : null}
      <div className="min-w-0 xl:col-span-2">
        <LeadSourcesCard />
      </div>
    </div>
  );
}
