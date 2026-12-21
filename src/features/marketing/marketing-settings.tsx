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

type SettingsTab = 'alerts' | 'dates' | 'ai';
const tabs: Array<{ value: SettingsTab; label: string }> = [
  { value: 'alerts', label: 'Alerts & approvals' },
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
      <SettingsBody tab={tab} />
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
  return (
    <SectionCard title="Settings" description="Defaults for this dealership's marketing desk">
      <div className="grid gap-4 md:grid-cols-3">
        <FormDialogField
          label="Quiet source after (hours)"
          required
          hint="No lead for this long from a source that usually sends some raises an alert."
        >
          <Input
            type="number"
            min={6}
            max={168}
            value={form.quiet_source_hours}
            onChange={(event) => set('quiet_source_hours', Number(event.target.value))}
            aria-label="Quiet source after (hours)"
          />
        </FormDialogField>
        <FormDialogField
          label="Only sources that send at least (a day)"
          required
          hint="Smaller sources are not watched."
        >
          <Input
            type="number"
            min={0.5}
            max={1000}
            step={0.5}
            value={form.quiet_source_min_daily}
            onChange={(event) => set('quiet_source_min_daily', Number(event.target.value))}
            aria-label="Only sources that send at least"
          />
        </FormDialogField>
        <FormDialogField label="Remind me of approvals after (hours)" required>
          <Input
            type="number"
            min={1}
            max={72}
            value={form.approval_reminder_hours}
            onChange={(event) => set('approval_reminder_hours', Number(event.target.value))}
            aria-label="Remind me of approvals after (hours)"
          />
        </FormDialogField>
        <label className="flex items-start gap-3 rounded-lg border border-slate-200 p-3">
          <Switch
            checked={form.quiet_source_alerts}
            onCheckedChange={(value) => set('quiet_source_alerts', value)}
            aria-label="Quiet-source alerts"
          />
          <span>
            <span className="block text-sm font-medium text-heading">Quiet-source alerts</span>
            <span className="block text-xs text-muted-foreground">
              Tell the desk when a lead source goes quiet.
            </span>
          </span>
        </label>
        <label className="flex items-start gap-3 rounded-lg border border-slate-200 p-3">
          <Switch
            checked={form.show_festivals}
            onCheckedChange={(value) => set('show_festivals', value)}
            aria-label="Festivals on the calendar"
          />
          <span>
            <span className="block text-sm font-medium text-heading">
              Festivals on the calendar
            </span>
            <span className="block text-xs text-muted-foreground">
              Indian festivals and national days with a ready idea.
            </span>
          </span>
        </label>
      </div>
      <div className="mt-4 flex justify-end">
        <Button
          disabled={save.isPending}
          onClick={() => save.mutate({ version: data.version, settings: form })}
        >
          Save settings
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
            <TableRow key={row.id}>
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
            <SelectTrigger className="w-full bg-white" aria-label="Kind">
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
