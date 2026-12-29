'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  BatteryWarning,
  CircleCheck,
  ClipboardCheck,
  DatabaseBackup,
  IndianRupee,
  MoonStar,
  Unplug,
} from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { chipClass } from '@/components/shared/metric-card';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import type { Tone } from '@/features/dashboards/dashboard-tone';
import type { PageSpec } from '@/lib/domain';
import { formatDateTime, formatDayMonth, formatNumber } from '@/lib/format';
import { cn } from '@/lib/utils';
import {
  alertKinds,
  saveAlertSettings,
  usePlatformAlerts,
  type AlertKind,
  type PlatformAlerts,
} from './platform-desk-api';
import { PlatformBody } from './platform-page-parts';
import { platformErrorText } from './reason-dialog';

const kindLook: Record<AlertKind, { icon: typeof Unplug; tone: Tone }> = {
  REVIEW: { icon: ClipboardCheck, tone: 'blue' },
  PAYMENT: { icon: IndianRupee, tone: 'rose' },
  CREDITS: { icon: BatteryWarning, tone: 'orange' },
  BACKUP: { icon: DatabaseBackup, tone: 'violet' },
  CONNECTION: { icon: Unplug, tone: 'amber' },
  QUIET: { icon: MoonStar, tone: 'cyan' },
};
const kinds = Object.keys(alertKinds) as AlertKind[];

/** `/super-admin/my-alerts`: what needs the Super Admin now, and how they want to be told. */
export function MyAlertsWorkspace({ spec }: { spec: PageSpec }) {
  const [kind, setKind] = useState<AlertKind | null>(null);
  const query = usePlatformAlerts();
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="What needs you now. Each one goes away by itself when it is fixed."
      />
      <PlatformBody query={query} what="My Alerts" reference="GDM-PLATFORM-ALERTS">
        {(data) => {
          const shown = kind ? data.open.filter((row) => row.kind === kind) : data.open;
          return (
            <>
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-3 xl:grid-cols-6">
                {kinds.map((key) => {
                  const { icon: Icon, tone } = kindLook[key];
                  const total = data.open.filter((row) => row.kind === key).length;
                  return (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={kind === key}
                      onClick={() => setKind(kind === key ? null : key)}
                      className={cn(
                        'rounded-xl border bg-white p-4 text-left transition-colors hover:border-blue-200',
                        kind === key && 'border-blue-500 ring-1 ring-blue-500',
                      )}
                    >
                      <span
                        className={cn('grid size-8 place-items-center rounded-lg', chipClass(tone))}
                      >
                        <Icon className="size-4" />
                      </span>
                      <span className="mt-3 block text-[26px] font-bold leading-none tabular-nums text-heading">
                        {formatNumber(total)}
                      </span>
                      <span className="mt-1.5 block text-[11px] font-medium text-heading-soft">
                        {alertKinds[key]}
                      </span>
                    </button>
                  );
                })}
              </div>
              <div className="grid items-start gap-4 xl:grid-cols-12">
                <SectionCard
                  className="xl:col-span-8"
                  title={kind ? alertKinds[kind] : 'Needs you now'}
                  description={`${formatNumber(shown.length)} open`}
                  flush
                >
                  {shown.length ? (
                    <ul className="max-h-[640px] divide-y overflow-y-auto">
                      {shown.map((row) => {
                        const { icon: Icon, tone } = kindLook[row.kind];
                        return (
                          <li key={row.id}>
                            <Link
                              href={row.href}
                              className="flex items-start gap-3 px-4 py-3 transition-colors hover:bg-muted/50"
                            >
                              <span
                                className={cn(
                                  'grid size-8 shrink-0 place-items-center rounded-lg',
                                  chipClass(tone),
                                )}
                              >
                                <Icon className="size-4" />
                              </span>
                              <span className="min-w-0 flex-1">
                                <span className="block text-sm font-semibold text-heading">
                                  {row.title}
                                </span>
                                <span className="block text-xs text-muted-foreground">
                                  {row.detail}
                                </span>
                              </span>
                              <span className="shrink-0 text-[11px] text-muted-foreground">
                                {formatDayMonth(row.opened_at)}
                              </span>
                            </Link>
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <EmptyState bare icon={CircleCheck} title="Nothing needs you" />
                  )}
                </SectionCard>
                <div className="space-y-4 xl:col-span-4">
                  <SettingsCard settings={data.settings} />
                  <SectionCard title="New and fixed" description="The last 14 days.">
                    <EChart
                      kind="bar"
                      className="h-44"
                      seriesNames={['New', 'Fixed']}
                      colors={['#f59e0b', '#10b981']}
                      data={data.days.map((row) => ({
                        name: formatDayMonth(row.day),
                        value: row.opened,
                        secondary: row.fixed,
                      }))}
                    />
                  </SectionCard>
                </div>
              </div>
              {data.fixed.length ? (
                <SectionCard title="Fixed in the last 30 days" flush>
                  <ul className="max-h-80 divide-y overflow-y-auto">
                    {data.fixed.map((row) => (
                      <li
                        key={row.id}
                        className="flex items-center justify-between gap-3 px-4 py-2 text-sm"
                      >
                        <span className="min-w-0 truncate">{row.title}</span>
                        <span className="flex shrink-0 items-center gap-2 text-[11px] text-muted-foreground">
                          <Badge variant="success">Fixed</Badge>
                          {formatDateTime(row.closed_at)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </SectionCard>
              ) : null}
            </>
          );
        }}
      </PlatformBody>
    </PageShell>
  );
}

function SettingsCard({ settings }: { settings: PlatformAlerts['settings'] }) {
  const client = useQueryClient();
  const [draft, setDraft] = useState(settings);
  const [quietDays, setQuietDays] = useState(String(settings.quiet_days));
  const next = { ...draft, quiet_days: Number(quietDays) };
  const changed = JSON.stringify(next) !== JSON.stringify(settings);
  const save = useMutation({
    meta: { toast: false },
    mutationFn: () => saveAlertSettings(next),
    onSuccess: async () => {
      toast.add({ type: 'success', title: 'Alert settings saved' });
      await client.invalidateQueries({ queryKey: ['platform-alerts'] });
    },
    onError: (error) =>
      toast.add({
        type: 'error',
        title: 'Not saved',
        description: platformErrorText(error, {
          INVALID_ALERT_SETTINGS: 'The quiet days must be between 2 and 60.',
        }),
      }),
  });
  return (
    <SectionCard title="How you are told" description="The bell always works for the ones left on.">
      <div className="space-y-3 text-sm">
        <Row label="Email me the serious ones">
          <Switch
            aria-label="Email me the serious ones"
            checked={draft.email_enabled}
            onCheckedChange={(on) => setDraft({ ...draft, email_enabled: on })}
          />
        </Row>
        {kinds.map((key) => (
          <Row key={key} label={alertKinds[key]}>
            <Switch
              aria-label={alertKinds[key]}
              checked={!draft.muted_kinds.includes(key)}
              onCheckedChange={(on) =>
                setDraft({
                  ...draft,
                  muted_kinds: on
                    ? draft.muted_kinds.filter((item) => item !== key)
                    : [...draft.muted_kinds, key],
                })
              }
            />
          </Row>
        ))}
        <Row label="Quiet means nobody signed in for">
          <span className="flex items-center gap-1.5">
            <Input
              type="number"
              min={2}
              max={60}
              className="h-8 w-16"
              aria-label="Quiet days"
              value={quietDays}
              onChange={(event) => setQuietDays(event.target.value)}
            />
            days
          </span>
        </Row>
        <Row label="Remind Business Owners about their bill">
          <Switch
            aria-label="Remind Business Owners about their bill"
            checked={draft.bill_reminders}
            onCheckedChange={(on) => setDraft({ ...draft, bill_reminders: on })}
          />
        </Row>
        <Button
          size="sm"
          className="w-full"
          disabled={!changed || save.isPending}
          onClick={() => save.mutate()}
        >
          {save.isPending ? 'Saving…' : 'Save'}
        </Button>
      </div>
    </SectionCard>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span>{label}</span>
      {children}
    </div>
  );
}
