'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CarFront, Coins, Mail, Star, TrendingDown, type LucideIcon } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Button } from '@/components/ui/button';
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
import { platformErrorText } from '@/features/platform/reason-dialog';
import type { PageSpec } from '@/lib/domain';
import { fetchAlerts, fetchDailyPreview, saveAlerts, type OwnerAlerts } from './owner-desk-api';

export function OwnerAlertsPage({ spec }: { spec: PageSpec }) {
  const scope = workspaceQueryScope(useWorkspaceSession());
  const client = useQueryClient();
  const key = ['owner-alerts', ...scope];
  const settings = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => fetchAlerts(signal),
    staleTime: 60_000,
  });
  const save = useMutation({
    meta: { toast: false },
    mutationFn: saveAlerts,
    onSuccess: (saved) => {
      client.setQueryData(key, saved);
      toast.add({ type: 'success', title: 'Saved' });
    },
    onError: () => void settings.refetch(),
  });
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="What you are told about. It comes to the bell here and to your phone."
      />
      {settings.isPending ? (
        <Skeleton className="h-80 rounded-xl" />
      ) : settings.isError ? (
        <ErrorState
          title="Your alerts could not be loaded"
          onRetry={() => void settings.refetch()}
          retrying={settings.isFetching}
        />
      ) : (
        <div className="grid items-start gap-4 xl:grid-cols-2">
          <Choices
            settings={settings.data}
            busy={save.isPending}
            onChange={(patch) => save.mutate({ ...settings.data, ...patch })}
          />
          <Preview hour={settings.data.daily_hour} />
          {save.isError ? (
            <p role="alert" className="text-sm text-destructive xl:col-span-2">
              {platformErrorText(
                save.error,
                { ALERT_SETTINGS_VERSION_CONFLICT: 'These were changed elsewhere. Try again.' },
                'The change was not saved. Try again.',
              )}
            </p>
          ) : null}
        </div>
      )}
    </PageShell>
  );
}

function Choices({
  settings,
  busy,
  onChange,
}: {
  settings: OwnerAlerts;
  busy: boolean;
  onChange: (patch: Partial<OwnerAlerts>) => void;
}) {
  return (
    <SectionCard title="Tell me when" flush>
      <div className="divide-y">
        <Row
          icon={CarFront}
          label="A car stays too long in stock"
          on={settings.stock_days !== null}
          busy={busy}
          onToggle={(on) => onChange({ stock_days: on ? 90 : null })}
        >
          <Pick
            label="Days in stock"
            value={settings.stock_days ?? 90}
            options={[60, 90, 120, 180]}
            text={(days) => `over ${days} days`}
            disabled={busy || settings.stock_days === null}
            onChange={(stock_days) => onChange({ stock_days })}
          />
        </Row>
        <Row
          icon={TrendingDown}
          label="Bookings fall at a showroom"
          note="last 7 days against the 7 before"
          on={settings.bookings_drop !== null}
          busy={busy}
          onToggle={(on) => onChange({ bookings_drop: on ? 20 : null })}
        >
          <Pick
            label="Fall in bookings"
            value={settings.bookings_drop ?? 20}
            options={[10, 20, 30, 50]}
            text={(share) => `by ${share}% or more`}
            disabled={busy || settings.bookings_drop === null}
            onChange={(bookings_drop) => onChange({ bookings_drop })}
          />
        </Row>
        <Row
          icon={Star}
          label="A customer leaves a bad review"
          on={settings.review_stars !== null}
          busy={busy}
          onToggle={(on) => onChange({ review_stars: on ? 2 : null })}
        >
          <Pick
            label="Stars"
            value={settings.review_stars ?? 2}
            options={[1, 2, 3]}
            text={(stars) => (stars === 1 ? '1 star' : `${stars} stars or less`)}
            disabled={busy || settings.review_stars === null}
            onChange={(review_stars) => onChange({ review_stars })}
          />
        </Row>
        <Row
          icon={Coins}
          label="Credits are low"
          note="AI and platform email stop at zero"
          on={settings.low_credits}
          busy={busy}
          onToggle={(low_credits) => onChange({ low_credits })}
        />
        <Row
          icon={Mail}
          label="Send these to my email too"
          on={settings.alert_email}
          busy={busy}
          onToggle={(alert_email) => onChange({ alert_email })}
        />
        <Row
          icon={Mail}
          label="Daily picture email"
          note="before noon it shows yesterday, later it shows today"
          on={settings.daily_hour !== null}
          busy={busy}
          onToggle={(on) => onChange({ daily_hour: on ? 20 : null })}
        >
          <Pick
            label="Time"
            value={settings.daily_hour ?? 20}
            options={[7, 8, 9, 18, 19, 20, 21]}
            text={(hour) => `at ${hour > 12 ? hour - 12 : hour} ${hour >= 12 ? 'pm' : 'am'}`}
            disabled={busy || settings.daily_hour === null}
            onChange={(daily_hour) => onChange({ daily_hour })}
          />
        </Row>
      </div>
    </SectionCard>
  );
}

function Row({
  icon: Icon,
  label,
  note,
  on,
  busy,
  onToggle,
  children,
}: {
  icon: LucideIcon;
  label: string;
  note?: string;
  on: boolean;
  busy: boolean;
  onToggle: (on: boolean) => void;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-3 px-4 py-3">
      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-blue-50 text-blue-700">
        <Icon className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-heading">{label}</p>
        {note ? <p className="text-[11px] text-muted-foreground">{note}</p> : null}
      </div>
      {children}
      <Switch checked={on} disabled={busy} onCheckedChange={onToggle} aria-label={label} />
    </div>
  );
}

function Pick({
  label,
  value,
  options,
  text,
  disabled,
  onChange,
}: {
  label: string;
  value: number;
  options: number[];
  text: (value: number) => string;
  disabled: boolean;
  onChange: (value: number) => void;
}) {
  return (
    <Select value={String(value)} onValueChange={(next) => onChange(Number(next))}>
      <SelectTrigger className="h-8 w-[150px] text-xs" aria-label={label} disabled={disabled}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option} value={String(option)}>
            {text(option)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** The real email with today's numbers, before anything is switched on. */
function Preview({ hour }: { hour: number | null }) {
  const scope = workspaceQueryScope(useWorkspaceSession());
  const [open, setOpen] = useState(false);
  const preview = useQuery({
    queryKey: ['owner-daily-preview', ...scope],
    queryFn: ({ signal }) => fetchDailyPreview(signal),
    enabled: open,
    staleTime: 60_000,
  });
  return (
    <SectionCard
      title="The daily email"
      description={
        hour === null ? 'Off. This is how it would look.' : "With today's numbers so far"
      }
      action={
        open ? null : (
          <Button size="sm" variant="outline" className="h-8 text-xs" onClick={() => setOpen(true)}>
            See it
          </Button>
        )
      }
    >
      {!open ? (
        <p className="py-10 text-center text-xs text-muted-foreground">
          Six numbers, the last seven days, each showroom, and what is waiting.
        </p>
      ) : preview.isPending ? (
        <Skeleton className="h-96" />
      ) : preview.isError ? (
        <ErrorState
          className="border-0"
          title="The email could not be shown"
          onRetry={() => void preview.refetch()}
        />
      ) : (
        <iframe
          title={preview.data.subject}
          sandbox=""
          srcDoc={preview.data.html}
          className="h-[820px] w-full rounded-lg border"
        />
      )}
    </SectionCard>
  );
}
