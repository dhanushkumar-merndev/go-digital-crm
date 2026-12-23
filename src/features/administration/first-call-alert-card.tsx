'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Separator } from '@/components/ui/separator';
import { Skeleton } from '@/components/ui/skeleton';
import { useHasAllBranches } from '@/components/providers/workspace-session-provider';
import { createClient } from '@/lib/supabase/client';

const settingsSchema = z.object({
  first_call_alert_minutes: z.coerce.number().int().min(1).max(240),
  lead_sla_minutes: z.coerce.number().int().min(5).max(10080),
});
type Settings = z.infer<typeof settingsSchema>;
const queryKey = ['lead-alert-settings'];

async function fetchSettings(signal: AbortSignal) {
  const { data, error } = await createClient().rpc('get_lead_alert_settings').abortSignal(signal);
  if (error) throw new Error(error.message);
  return settingsSchema.parse(data);
}

async function saveFirstCallMinutes(minutes: number) {
  const { data, error } = await createClient().rpc('update_lead_alert_settings', {
    target_first_call_alert_minutes: minutes,
  });
  if (error) throw new Error(error.message);
  return z.object({ first_call_alert_minutes: z.coerce.number().int() }).parse(data);
}

async function saveSlaMinutes(minutes: number) {
  const { data, error } = await createClient().rpc('update_lead_sla_minutes', {
    target_lead_sla_minutes: minutes,
  });
  if (error) throw new Error(error.message);
  return z.object({ lead_sla_minutes: z.coerce.number().int() }).parse(data);
}

/** "1 day 2 hours" for a number of minutes, so 1440 reads as a day. */
function describeMinutes(minutes: number) {
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  const parts = [
    days ? `${days} day${days === 1 ? '' : 's'}` : '',
    hours ? `${hours} hour${hours === 1 ? '' : 's'}` : '',
    rest ? `${rest} min` : '',
  ].filter(Boolean);
  return parts.join(' ') || '0 min';
}

function MinutesSetting({
  id,
  label,
  description,
  current,
  min,
  max,
  save,
}: {
  id: string;
  label: string;
  description: string;
  current: number;
  min: number;
  max: number;
  save: (minutes: number) => Promise<Partial<Settings>>;
}) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<string | null>(null);
  const mutation = useMutation({
    mutationFn: save,
    onSuccess: (data) => {
      queryClient.setQueryData<Settings>(queryKey, (previous) =>
        previous ? { ...previous, ...data } : previous,
      );
      setDraft(null);
    },
  });
  const value = draft ?? String(current);
  const minutes = Number(value);
  const canEdit = useHasAllBranches();
  const valid = canEdit && Number.isInteger(minutes) && minutes >= min && minutes <= max;

  return (
    <form
      className="grid gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid) mutation.mutate(minutes);
      }}
    >
      <div>
        <h3 className="text-sm font-semibold">{label}</h3>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <div className="grid gap-2">
          <Label htmlFor={id}>Minutes</Label>
          <Input
            disabled={!canEdit}
            id={id}
            className="w-40"
            type="number"
            min={min}
            max={max}
            step={1}
            required
            value={value}
            onChange={(event) => setDraft(event.target.value)}
          />
        </div>
        <Button type="submit" disabled={!valid || mutation.isPending || minutes === current}>
          {mutation.isPending ? 'Saving…' : 'Save'}
        </Button>
        {valid && (
          <span className="pb-2 text-sm text-muted-foreground">= {describeMinutes(minutes)}</span>
        )}
      </div>
      {mutation.isError && (
        <p className="text-sm text-destructive">
          The setting was not saved. Use a whole number from {min} to {max}.
        </p>
      )}
    </form>
  );
}

/**
 * Lead & Assignment Settings: how long a fresh lead may wait for its first call, and its SLA.
 * Both notify the lead's owner and their Team Manager once; passing the SLA also marks the
 * lead SLA Risk.
 */
export function FirstCallAlertCard() {
  const canEdit = useHasAllBranches();
  const settings = useQuery({ queryKey, queryFn: ({ signal }) => fetchSettings(signal) });

  return (
    <Card>
      <CardHeader>
        <h2 className="text-base font-semibold">Lead response time</h2>
        <p className="text-sm text-muted-foreground">
          How quickly a new lead must be called. The lead&apos;s owner and their Team Manager are
          notified once when a limit passes.
          {canEdit ? '' : ' Shared by every branch, so it is view only here.'}
        </p>
      </CardHeader>
      <CardContent>
        {settings.isPending ? (
          <Skeleton className="h-24 w-full max-w-md" />
        ) : settings.isError ? (
          <Alert variant="destructive">
            <AlertDescription className="flex items-center justify-between gap-3">
              The settings could not be loaded.
              <Button size="sm" variant="outline" onClick={() => void settings.refetch()}>
                Retry
              </Button>
            </AlertDescription>
          </Alert>
        ) : (
          <div className="grid gap-5">
            <MinutesSetting
              id="first-call-alert-minutes"
              label="First-call alert"
              description="A reminder when a new lead has had no call after this many minutes."
              current={settings.data.first_call_alert_minutes}
              min={1}
              max={240}
              save={saveFirstCallMinutes}
            />
            <Separator />
            <MinutesSetting
              id="lead-sla-minutes"
              label="Lead SLA"
              description="A new lead not contacted within this time turns SLA Risk and is escalated to the Team Manager. Applies to every source, including manual leads, from the next lead created."
              current={settings.data.lead_sla_minutes}
              min={5}
              max={10080}
              save={saveSlaMinutes}
            />
          </div>
        )}
      </CardContent>
    </Card>
  );
}
