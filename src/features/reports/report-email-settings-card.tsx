'use client';

import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { EyeIcon, MailIcon, SendIcon } from 'lucide-react';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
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
  fetchReportEmailSettings,
  previewReportEmail,
  reportEmailErrorLabels,
  reportEmailMessage,
  reportEmailSettingsKey,
  saveReportEmailSettings,
  sendReportEmailTest,
  sendReportEmailsNow,
  type ReportEmailPeriod,
  type ReportEmailRun,
  type ReportEmailSettings,
} from './report-email-api';

const periodLabel: Record<ReportEmailPeriod, string> = { WEEKLY: 'Weekly', MONTHLY: 'Monthly' };
const triggerLabel: Record<ReportEmailRun['trigger_kind'], string> = {
  SCHEDULED: 'Scheduled',
  MANUAL: 'Sent now',
  TEST: 'Test',
};

function formatWhen(value: string) {
  return new Intl.DateTimeFormat('en-IN', {
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(value));
}

function formatPeriod(run: ReportEmailRun) {
  const options: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short' };
  const start = new Date(`${run.period_start}T00:00:00`);
  if (run.period_kind === 'MONTHLY')
    return new Intl.DateTimeFormat('en-IN', { month: 'long', year: 'numeric' }).format(start);
  const end = new Date(`${run.period_end}T00:00:00`);
  return `${new Intl.DateTimeFormat('en-IN', options).format(start)} – ${new Intl.DateTimeFormat('en-IN', options).format(end)}`;
}

/**
 * Scheduled email reports: a Client Admin turns weekly and monthly emails on, picks who
 * gets them, previews each role's email and can send a test or send now. Every person gets
 * the numbers for their own job and showrooms. The Business Owner sees the same card read-only.
 */
export function ReportEmailSettingsCard() {
  const settings = useQuery({
    queryKey: reportEmailSettingsKey,
    queryFn: ({ signal }) => fetchReportEmailSettings(signal),
  });
  if (settings.isPending) return <Skeleton className="h-64 w-full rounded-xl" />;
  if (settings.isError)
    return (
      <Card className="border-slate-200/90 shadow-none">
        <CardContent className="flex items-center justify-between gap-3 p-4 text-sm">
          <span className="text-muted-foreground">Could not load the email report settings.</span>
          <Button size="sm" variant="outline" onClick={() => void settings.refetch()}>
            Try again
          </Button>
        </CardContent>
      </Card>
    );
  // Keyed by version so a save or a refetch resets the local draft.
  return <SettingsForm key={settings.data.version} data={settings.data} />;
}

function SettingsForm({ data }: { data: ReportEmailSettings }) {
  const client = useQueryClient();
  const [weekly, setWeekly] = useState(data.weekly_enabled);
  const [monthly, setMonthly] = useState(data.monthly_enabled);
  const [roles, setRoles] = useState(() =>
    data.roles.filter((role) => role.selected).map((role) => role.role_key),
  );
  const [preview, setPreview] = useState(false);
  const [confirmSend, setConfirmSend] = useState<ReportEmailPeriod | null>(null);
  const readOnly = !data.can_edit;
  const dirty =
    weekly !== data.weekly_enabled ||
    monthly !== data.monthly_enabled ||
    [...roles].sort().join() !==
      data.roles
        .filter((role) => role.selected)
        .map((role) => role.role_key)
        .sort()
        .join();
  const recipients = useMemo(
    () =>
      data.roles
        .filter((role) => roles.includes(role.role_key))
        .reduce((sum, role) => sum + role.people, 0),
    [data.roles, roles],
  );

  const save = useMutation({
    mutationFn: () => saveReportEmailSettings({ weekly, monthly, roles, version: data.version }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: reportEmailSettingsKey });
      toast.add({ type: 'success', title: 'Email report settings saved' });
    },
    onError: (error) => toast.add({ type: 'error', title: reportEmailMessage(error) }),
  });
  const sendNow = useMutation({
    mutationFn: (period: ReportEmailPeriod) => sendReportEmailsNow(period),
    onSuccess: async (result) => {
      setConfirmSend(null);
      await client.invalidateQueries({ queryKey: reportEmailSettingsKey });
      toast.add({
        type: 'success',
        title: `Sending to ${result.recipients} ${result.recipients === 1 ? 'person' : 'people'}`,
        description: 'Each gets the report for their own role. It shows below as it goes out.',
      });
    },
  });

  return (
    <Card className="overflow-hidden border-slate-200/90 shadow-none">
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3 border-b border-slate-100 p-4">
        <div className="flex min-w-0 items-start gap-3">
          <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
            <MailIcon className="size-4" aria-hidden />
          </span>
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-foreground">Scheduled email reports</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Each manager gets their own numbers, for their own showrooms, from our email.
              {readOnly ? ' Your Client Admin manages who receives them.' : ''}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" onClick={() => setPreview(true)}>
            <EyeIcon className="size-3.5" aria-hidden />
            Preview
          </Button>
          {readOnly ? null : (
            <Button
              size="sm"
              variant="outline"
              disabled={dirty || recipients === 0}
              title={dirty ? 'Save first' : undefined}
              onClick={() => setConfirmSend(weekly || !monthly ? 'WEEKLY' : 'MONTHLY')}
            >
              <SendIcon className="size-3.5" aria-hidden />
              Send now
            </Button>
          )}
        </div>
      </CardHeader>
      <CardContent className="grid gap-4 p-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
        <div className="grid content-start gap-3">
          <ScheduleRow
            title="Weekly report"
            detail={`Last week, Monday to Sunday. Every Monday at 9:00 am · next ${data.next_weekly}`}
            checked={weekly}
            disabled={readOnly}
            onChange={setWeekly}
          />
          <ScheduleRow
            title="Monthly report"
            detail={`Last month. On the 1st at 9:00 am · next ${data.next_monthly}`}
            checked={monthly}
            disabled={readOnly}
            onChange={setMonthly}
          />
          <div className="rounded-lg border border-slate-200 p-3">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-semibold text-foreground">Who receives them</p>
              <Badge variant="secondary">
                {recipients} {recipients === 1 ? 'person' : 'people'}
              </Badge>
            </div>
            <div className="mt-2 grid gap-1.5 sm:grid-cols-2">
              {data.roles.map((role) => (
                <label
                  key={role.role_key}
                  className="flex items-center gap-2 rounded-md px-1.5 py-1 text-xs hover:bg-slate-50"
                >
                  <Checkbox
                    checked={roles.includes(role.role_key)}
                    disabled={readOnly}
                    onCheckedChange={(checked) =>
                      setRoles((current) =>
                        checked
                          ? [...current, role.role_key]
                          : current.filter((key) => key !== role.role_key),
                      )
                    }
                  />
                  <span className="min-w-0 flex-1 truncate">{role.name}</span>
                  <span className="text-muted-foreground tabular-nums">{role.people}</span>
                </label>
              ))}
            </div>
            <p className="mt-2 text-[11px] text-muted-foreground">
              Only people with a working email address are counted.
            </p>
          </div>
          {readOnly ? null : (
            <div className="flex justify-end gap-2">
              <Button
                size="sm"
                variant="ghost"
                disabled={!dirty || save.isPending}
                onClick={() => {
                  setWeekly(data.weekly_enabled);
                  setMonthly(data.monthly_enabled);
                  setRoles(data.roles.filter((role) => role.selected).map((role) => role.role_key));
                }}
              >
                Undo
              </Button>
              <Button size="sm" disabled={!dirty || save.isPending} onClick={() => save.mutate()}>
                {save.isPending ? 'Saving…' : 'Save'}
              </Button>
            </div>
          )}
        </div>
        <RecentSends runs={data.runs} />
      </CardContent>

      {preview ? (
        <PreviewDialog
          roles={data.roles}
          canSend={!readOnly}
          defaultRole={roles[0] ?? data.roles[0]?.role_key ?? ''}
          onClose={() => setPreview(false)}
        />
      ) : null}

      <FormDialog
        open={confirmSend !== null}
        onOpenChange={(open) => {
          if (!open) {
            setConfirmSend(null);
            sendNow.reset();
          }
        }}
        title="Send the reports now?"
        description={`${recipients} ${recipients === 1 ? 'person gets' : 'people get'} an email straight away, each with the numbers for their own role. The scheduled emails still go out as usual.`}
        submitLabel="Send now"
        pendingLabel="Sending…"
        pending={sendNow.isPending}
        error={sendNow.error ? reportEmailMessage(sendNow.error) : null}
        onSubmit={(event) => {
          event.preventDefault();
          if (confirmSend) sendNow.mutate(confirmSend);
        }}
      >
        <FormDialogSection title="Report">
          <FormDialogField label="Which report" className="sm:col-span-2">
            <Select
              value={confirmSend ?? 'WEEKLY'}
              onValueChange={(value) => setConfirmSend(value as ReportEmailPeriod)}
            >
              <SelectTrigger className="w-full bg-white">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="WEEKLY">Weekly · last week</SelectItem>
                <SelectItem value="MONTHLY">Monthly · last month</SelectItem>
              </SelectContent>
            </Select>
          </FormDialogField>
        </FormDialogSection>
      </FormDialog>
    </Card>
  );
}

function ScheduleRow({
  title,
  detail,
  checked,
  disabled,
  onChange,
}: {
  title: string;
  detail: string;
  checked: boolean;
  disabled: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <label className="flex items-start justify-between gap-3 rounded-lg border border-slate-200 p-3">
      <span className="min-w-0">
        <span className="block text-xs font-semibold text-foreground">{title}</span>
        <span className="mt-0.5 block text-[11px] text-muted-foreground">{detail}</span>
      </span>
      <Switch checked={checked} disabled={disabled} onCheckedChange={onChange} aria-label={title} />
    </label>
  );
}

function RecentSends({ runs }: { runs: ReportEmailRun[] }) {
  return (
    <div className="min-w-0 rounded-lg border border-slate-200">
      <p className="border-b border-slate-100 px-3 py-2 text-xs font-semibold text-foreground">
        Recent sends
      </p>
      {runs.length === 0 ? (
        <p className="px-3 py-6 text-center text-xs text-muted-foreground">
          Nothing sent yet. Turn a report on, or use Preview to see what people will get.
        </p>
      ) : (
        <ul className="divide-y divide-slate-100">
          {runs.map((run) => (
            <li
              key={`${run.created_at}-${run.trigger_kind}-${run.period_kind}`}
              className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
            >
              <span className="min-w-0">
                <span className="font-medium text-foreground">
                  {periodLabel[run.period_kind]} · {formatPeriod(run)}
                </span>
                <span className="block text-[11px] text-muted-foreground">
                  {triggerLabel[run.trigger_kind]} · {formatWhen(run.created_at)}
                  {run.failed > 0 && run.errors.length > 0
                    ? ` · ${run.errors
                        .filter(Boolean)
                        .map((code) => reportEmailErrorLabels[code as string] ?? code)
                        .join(', ')}`
                    : ''}
                </span>
              </span>
              <span className="flex items-center gap-1.5">
                {run.sent > 0 ? <Badge variant="success">{run.sent} sent</Badge> : null}
                {run.pending > 0 ? <Badge variant="info">{run.pending} sending</Badge> : null}
                {run.failed > 0 ? <Badge variant="destructive">{run.failed} failed</Badge> : null}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function PreviewDialog({
  roles,
  canSend,
  defaultRole,
  onClose,
}: {
  roles: ReportEmailSettings['roles'];
  canSend: boolean;
  defaultRole: string;
  onClose: () => void;
}) {
  const [period, setPeriod] = useState<ReportEmailPeriod>('WEEKLY');
  const [roleKey, setRoleKey] = useState(defaultRole);
  const email = useQuery({
    queryKey: ['report-email-preview', period, roleKey],
    queryFn: () => previewReportEmail(period, roleKey),
    enabled: Boolean(roleKey),
    retry: false,
  });
  const test = useMutation({
    mutationFn: () => sendReportEmailTest(period, roleKey),
    onSuccess: (result) =>
      toast.add({
        type: 'success',
        title: `Test sent to ${result.email}`,
        description: 'It arrives within a minute or two.',
      }),
    onError: (error) => toast.add({ type: 'error', title: reportEmailMessage(error) }),
  });
  return (
    <Dialog open onOpenChange={(open) => (open ? null : onClose())}>
      <DialogContent size="xl" className="gap-3">
        <DialogHeader>
          <DialogTitle>Email preview</DialogTitle>
        </DialogHeader>
        <div className="flex flex-wrap items-end gap-2">
          <label className="grid gap-1 text-[10px] font-medium text-label">
            Report
            <Select value={period} onValueChange={(value) => setPeriod(value as ReportEmailPeriod)}>
              <SelectTrigger className="h-8 w-36">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="WEEKLY">Weekly</SelectItem>
                <SelectItem value="MONTHLY">Monthly</SelectItem>
              </SelectContent>
            </Select>
          </label>
          <label className="grid gap-1 text-[10px] font-medium text-label">
            As seen by
            <Select value={roleKey} onValueChange={(value) => setRoleKey(value ?? '')}>
              <SelectTrigger className="h-8 w-56">
                <SelectValue placeholder="Pick a role" />
              </SelectTrigger>
              <SelectContent>
                {roles.map((role) => (
                  <SelectItem key={role.role_key} value={role.role_key}>
                    {role.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
          <span className="pb-1.5 text-xs text-muted-foreground">
            {email.data?.person ? `Numbers for ${email.data.person}` : null}
          </span>
          {canSend ? (
            <Button
              size="sm"
              variant="outline"
              className="ml-auto"
              disabled={!email.data || test.isPending}
              onClick={() => test.mutate()}
            >
              <SendIcon className="size-3.5" aria-hidden />
              {test.isPending ? 'Sending…' : 'Send test to me'}
            </Button>
          ) : null}
        </div>
        {email.data ? (
          <p className="truncate text-xs text-muted-foreground">
            Subject: <span className="text-foreground">{email.data.subject}</span>
          </p>
        ) : null}
        <div className="h-[60vh] overflow-hidden rounded-lg border border-slate-200 bg-slate-100">
          {email.isPending ? (
            <Skeleton className="h-full w-full" />
          ) : email.isError ? (
            <p className="p-6 text-center text-sm text-muted-foreground">
              {reportEmailMessage(email.error)}
            </p>
          ) : (
            <iframe
              title="Email preview"
              sandbox=""
              srcDoc={email.data?.html}
              className="h-full w-full bg-white"
            />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
