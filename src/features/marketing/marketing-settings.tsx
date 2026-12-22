'use client';

import { useQuery } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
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
import { Switch } from '@/components/ui/switch';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import type { PageSpec } from '@/lib/domain';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import { PromptSettingsCard } from './ai-image-creation-workspace';
import { CommentRules } from './comment-rules';
import {
  fetchMarketingSettings,
  saveMarketingOccasion,
  saveMarketingSettings,
  setOccasionHidden,
  type MarketingOccasion,
  type MarketingSettings,
} from './marketing-desk-api';
import { dateOnly, istDate, useMarketingAction } from './marketing-desk-shared';

// Settings (owner review 2026-12-17), the Digital Marketing Manager's page: quiet-source alerts and
// approval reminders, the dealership's own launch, event and offer dates (and which festivals show
// on the calendar), and the guidance every AI image follows. The Executive does not see this page.

type SettingsTab = 'alerts' | 'comments' | 'keywords' | 'dates' | 'ai';
const tabs: Array<{ value: SettingsTab; label: string }> = [
  { value: 'alerts', label: 'Alerts & approvals' },
  { value: 'comments', label: 'Comment replies' },
  { value: 'keywords', label: 'Keyword messages' },
  { value: 'dates', label: 'Dates' },
  { value: 'ai', label: 'AI guidance' },
];
const tableHead = 'h-9 bg-slate-50 text-xs font-semibold uppercase tracking-wide text-heading-soft';

function setOccasionHiddenInput(input: { occasionId: string; hidden: boolean }) {
  return setOccasionHidden(input.occasionId, input.hidden);
}

export function MarketingSettingsPage({ spec }: { spec: PageSpec }) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const initial = searchParams.get('tab') as SettingsTab | null;
  const [tab, setTab] = useState<SettingsTab>(
    tabs.some((item) => item.value === initial) ? (initial as SettingsTab) : 'alerts',
  );
  return (
    <PageShell>
      <PageHeader spec={{ ...spec, primaryAction: undefined }} />
      <UnderlineTabs
        ariaLabel="Settings"
        tabs={tabs}
        value={tab}
        onValueChange={(next) => {
          setTab(next);
          const params = new URLSearchParams(searchParams.toString());
          params.set('tab', next);
          router.replace(`${pathname}?${params.toString()}`, { scroll: false });
        }}
      />
      {tab === 'comments' || tab === 'keywords' ? (
        <CommentRules tab={tab} />
      ) : (
        <SettingsBody tab={tab} />
      )}
    </PageShell>
  );
}

function SettingsBody({ tab }: { tab: SettingsTab }) {
  const settings = useQuery({
    queryKey: ['marketing-desk', 'settings'],
    queryFn: ({ signal }) => fetchMarketingSettings(signal),
    retry: retryRpcRead,
  });
  if (settings.isError)
    return (
      <ErrorState
        title="Settings could not be loaded"
        reference="GDM-MARKETING-SETTINGS"
        onRetry={() => void settings.refetch()}
        retrying={settings.isFetching}
      />
    );
  if (!settings.data) return <Skeleton className="h-64 rounded-xl" />;
  if (tab === 'dates') return <OccasionsCard occasions={settings.data.occasions} />;
  if (tab === 'ai') return <PromptSettingsCard />;
  return <SettingsForm key={settings.data.version} data={settings.data} />;
}

function SettingsForm({ data }: { data: MarketingSettings }) {
  const [form, setForm] = useState(data.settings);
  const save = useMarketingAction(saveMarketingSettings, 'Settings saved');
  const set = <Key extends keyof typeof form>(key: Key, value: (typeof form)[Key]) =>
    setForm((current) => ({ ...current, [key]: value }));
  const changed = (Object.keys(form) as Array<keyof typeof form>).some(
    (key) => form[key] !== data.settings[key],
  );
  return (
    <SectionCard
      title="Alerts and calendar"
      description="How the desk is told about quiet sources and waiting approvals"
      flush
    >
      <div className="divide-y divide-slate-100">
        <section className="grid gap-4 px-4 py-4 lg:grid-cols-[16rem_minmax(0,1fr)]">
          <div>
            <h3 className="text-sm font-semibold text-heading">Quiet lead sources</h3>
            <p className="mt-0.5 text-xs text-muted-foreground">
              A source that usually sends leads and goes quiet raises one alert a day.
            </p>
          </div>
          <div className="space-y-3">
            <label className="flex items-center gap-3">
              <Switch
                checked={form.quiet_source_alerts}
                onCheckedChange={(value) => set('quiet_source_alerts', value)}
                aria-label="Quiet-source alerts"
              />
              <span className="text-sm font-medium text-heading">Tell the desk</span>
            </label>
            <div
              className={cn(
                'grid gap-4 sm:grid-cols-2',
                !form.quiet_source_alerts && 'pointer-events-none opacity-50',
              )}
            >
              <FormDialogField
                label="Quiet after (hours)"
                required
                hint="No lead from the source for this long."
              >
                <Input
                  type="number"
                  min={6}
                  max={168}
                  value={form.quiet_source_hours}
                  disabled={!form.quiet_source_alerts}
                  onChange={(event) => set('quiet_source_hours', Number(event.target.value))}
                  aria-label="Quiet after (hours)"
                />
              </FormDialogField>
              <FormDialogField
                label="Watch sources with at least (leads a day)"
                required
                hint="Smaller sources are not watched."
              >
                <Input
                  type="number"
                  min={0.5}
                  max={1000}
                  step={0.5}
                  value={form.quiet_source_min_daily}
                  disabled={!form.quiet_source_alerts}
                  onChange={(event) => set('quiet_source_min_daily', Number(event.target.value))}
                  aria-label="Watch sources with at least (leads a day)"
                />
              </FormDialogField>
            </div>
          </div>
        </section>
        <section className="grid gap-4 px-4 py-4 lg:grid-cols-[16rem_minmax(0,1fr)]">
          <div>
            <h3 className="text-sm font-semibold text-heading">Approval reminders</h3>
            <p className="mt-0.5 text-xs text-muted-foreground">
              When an Executive&apos;s post or send has waited this long, you are reminded.
            </p>
          </div>
          <FormDialogField label="Remind me after (hours)" required className="max-w-xs">
            <Input
              type="number"
              min={1}
              max={72}
              value={form.approval_reminder_hours}
              onChange={(event) => set('approval_reminder_hours', Number(event.target.value))}
              aria-label="Remind me after (hours)"
            />
          </FormDialogField>
        </section>
        <section className="grid gap-4 px-4 py-4 lg:grid-cols-[16rem_minmax(0,1fr)]">
          <div>
            <h3 className="text-sm font-semibold text-heading">Calendar</h3>
            <p className="mt-0.5 text-xs text-muted-foreground">
              What the Content Planner shows besides your own posts.
            </p>
          </div>
          <label className="flex items-start gap-3">
            <Switch
              checked={form.show_festivals}
              onCheckedChange={(value) => set('show_festivals', value)}
              aria-label="Festivals on the calendar"
            />
            <span>
              <span className="block text-sm font-medium text-heading">
                Festivals and national days
              </span>
              <span className="block text-xs text-muted-foreground">
                Each comes with a ready post idea.
              </span>
            </span>
          </label>
        </section>
      </div>
      <div className="flex items-center justify-end gap-3 border-t border-slate-100 px-4 py-3">
        {changed ? <span className="text-xs text-amber-700">Not saved yet</span> : null}
        <Button
          variant="outline"
          disabled={!changed || save.isPending}
          onClick={() => setForm(data.settings)}
        >
          Undo changes
        </Button>
        <Button
          disabled={!changed || save.isPending}
          onClick={() => save.mutate({ version: data.version, settings: form })}
        >
          {save.isPending ? 'Saving…' : 'Save settings'}
        </Button>
      </div>
    </SectionCard>
  );
}

const kindLabels: Record<string, string> = {
  FESTIVAL: 'Festival',
  NATIONAL: 'National day',
  LAUNCH: 'Launch',
  EVENT: 'Showroom event',
  OFFER: 'Offer',
};

function OccasionsCard({ occasions }: { occasions: MarketingOccasion[] }) {
  const [editing, setEditing] = useState<MarketingOccasion | 'new' | null>(null);
  const remove = useMarketingAction(saveMarketingOccasion, 'Date removed');
  const hide = useMarketingAction(setOccasionHiddenInput, (input) =>
    input.hidden ? 'Hidden from the calendar' : 'Shown on the calendar',
  );
  // Your own dates first; then the CRM's festivals for the next 90 days.
  const limit = istDate(90);
  const rows = [
    ...occasions.filter((row) => row.own),
    ...occasions.filter((row) => !row.own && row.date <= limit),
  ];
  return (
    <SectionCard
      title="Launches, events and offers"
      description="Your own dates on the Content Planner; festivals come with the CRM"
      flush
      action={
        <Button size="sm" variant="outline" onClick={() => setEditing('new')}>
          <Plus className="size-3.5" />
          Add a date
        </Button>
      }
    >
      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className={cn(tableHead, 'pl-4')}>Day</TableHead>
              <TableHead className={tableHead}>Name</TableHead>
              <TableHead className={tableHead}>Kind</TableHead>
              <TableHead className={tableHead}>Idea</TableHead>
              <TableHead className={cn(tableHead, 'pr-4 text-right')} />
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={row.id} className="hover:bg-slate-50/80">
                <TableCell className="pl-4 text-xs">{dateOnly(row.date)}</TableCell>
                <TableCell className="font-medium text-heading">
                  {row.name}
                  {row.branch ? (
                    <span className="block text-xs font-normal text-muted-foreground">
                      {row.branch}
                    </span>
                  ) : null}
                </TableCell>
                <TableCell className="text-xs">
                  {kindLabels[row.kind] ?? row.kind}
                  {!row.own ? (
                    <span className="block text-xs text-muted-foreground">
                      {row.hidden ? 'From the CRM · hidden' : 'From the CRM'}
                    </span>
                  ) : null}
                </TableCell>
                <TableCell
                  className="max-w-80 truncate text-xs text-heading-soft"
                  title={row.idea ?? undefined}
                >
                  {row.idea ?? '—'}
                </TableCell>
                <TableCell className="pr-4 text-right">
                  {row.own ? (
                    <span className="inline-flex gap-1">
                      <Button size="sm" variant="ghost" onClick={() => setEditing(row)}>
                        Edit
                      </Button>
                      <Button
                        size="icon"
                        variant="ghost"
                        aria-label={`Remove ${row.name}`}
                        disabled={remove.isPending}
                        onClick={() =>
                          remove.mutate({
                            occasionId: row.id,
                            version: row.version,
                            occasion: {
                              date: row.date,
                              name: row.name,
                              kind: row.kind,
                              idea: row.idea,
                              branch_id: row.branch_id,
                            },
                            remove: true,
                          })
                        }
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </span>
                  ) : (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={hide.isPending}
                      onClick={() => hide.mutate({ occasionId: row.id, hidden: !row.hidden })}
                      aria-label={`${row.hidden ? 'Show' : 'Hide'} ${row.name}`}
                    >
                      {row.hidden ? 'Show' : 'Hide'}
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      {editing ? (
        <OccasionDialog
          occasion={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </SectionCard>
  );
}

function OccasionDialog({
  occasion,
  onClose,
}: {
  occasion: MarketingOccasion | null;
  onClose: () => void;
}) {
  const [date, setDate] = useState(occasion?.date ?? istDate(7));
  const [name, setName] = useState(occasion?.name ?? '');
  const [kind, setKind] = useState(occasion?.kind ?? 'LAUNCH');
  const [idea, setIdea] = useState(occasion?.idea ?? '');
  const save = useMarketingAction(
    saveMarketingOccasion,
    occasion ? 'Date saved' : 'Date added',
    onClose,
  );
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={occasion ? `Edit · ${occasion.name}` : 'Add a date'}
      description="It shows on the Content Planner with a Plan a post button."
      size="md"
      submitLabel="Save"
      pending={save.isPending}
      submitDisabled={!date || name.trim().length < 2}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          occasionId: occasion?.id ?? null,
          version: occasion?.version ?? null,
          occasion: {
            date,
            name: name.trim(),
            kind,
            idea: idea.trim() || null,
            branch_id: occasion?.branch_id ?? null,
          },
        });
      }}
    >
      <FormDialogSection title="Date">
        <FormDialogField label="Day" required>
          <DatePickerInput value={date} onChange={setDate} clearable={false} aria-label="Day" />
        </FormDialogField>
        <FormDialogField label="Kind" required>
          <Select value={kind} onValueChange={(value) => setKind(String(value))}>
            <SelectTrigger className="w-full bg-white [&>span]:truncate" aria-label="Kind">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {['LAUNCH', 'EVENT', 'OFFER', 'FESTIVAL', 'NATIONAL'].map((value) => (
                <SelectItem key={value} value={value}>
                  {kindLabels[value]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Name" required className="col-span-full">
          <Input
            value={name}
            maxLength={120}
            onChange={(event) => setName(event.target.value)}
            aria-label="Name"
          />
        </FormDialogField>
        <FormDialogField label="Idea for the post" optional className="col-span-full">
          <Textarea
            value={idea}
            maxLength={500}
            onChange={(event) => setIdea(event.target.value)}
            aria-label="Idea for the post"
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}
