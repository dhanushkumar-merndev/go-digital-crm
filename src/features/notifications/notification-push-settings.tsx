'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BellRing, LoaderCircle } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import {
  disableWebPush,
  enableWebPush,
  fetchNotificationPreferences,
  notificationTypeLabel,
  pushAvailabilityMessage,
  setNotificationMute,
  webPushAvailability,
  webPushEnabledFor,
  webPushMessage,
  type NotificationPreferences,
  type PushAvailability,
} from './web-push';

const preferencesKey = (userId: string) => ['notification-preferences', userId] as const;

/** "Notifications on this device" plus a mute switch for every alert type the user gets. */
export function NotificationPushSettings({ userId }: { userId: string }) {
  const queryClient = useQueryClient();
  const [availability, setAvailability] = useState<PushAvailability>();
  const [enabled, setEnabled] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    let live = true;
    void webPushAvailability().then((value) => {
      if (!live) return;
      setAvailability(value);
      setEnabled(webPushEnabledFor(userId));
    });
    return () => {
      live = false;
    };
  }, [userId]);

  const preferences = useQuery({
    queryKey: preferencesKey(userId),
    queryFn: fetchNotificationPreferences,
    staleTime: 60_000,
  });

  const device = useMutation({
    mutationFn: async (turnOn: boolean) => {
      if (turnOn) await enableWebPush(userId);
      else await disableWebPush();
      return turnOn;
    },
    onMutate: () => setError(undefined),
    onSuccess: (turnOn) => {
      setEnabled(turnOn);
      void queryClient.invalidateQueries({ queryKey: preferencesKey(userId) });
    },
    onError: (failure) => {
      setError(webPushMessage(failure));
      void webPushAvailability().then(setAvailability);
    },
  });

  const mute = useMutation({
    mutationFn: ({ eventType, muted }: { eventType: string; muted: boolean }) =>
      setNotificationMute(eventType, muted),
    onMutate: async ({ eventType, muted }) => {
      setError(undefined);
      const key = preferencesKey(userId);
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<NotificationPreferences>(key);
      if (previous)
        queryClient.setQueryData<NotificationPreferences>(key, {
          ...previous,
          muted: muted
            ? [...previous.muted, eventType]
            : previous.muted.filter((type) => type !== eventType),
        });
      return { previous };
    },
    onError: (failure, _input, context) => {
      if (context?.previous) queryClient.setQueryData(preferencesKey(userId), context.previous);
      setError(webPushMessage(failure));
    },
    onSettled: () => void queryClient.invalidateQueries({ queryKey: preferencesKey(userId) }),
  });

  const types = preferences.data
    ? Array.from(new Set([...preferences.data.received, ...preferences.data.muted])).sort((a, b) =>
        notificationTypeLabel(a).localeCompare(notificationTypeLabel(b)),
      )
    : [];
  const muted = new Set(preferences.data?.muted ?? []);
  const canToggleDevice = availability === 'AVAILABLE' || (enabled && availability !== undefined);

  return (
    <section className="space-y-3 rounded-xl border p-4" aria-labelledby="push-settings-title">
      <div className="flex items-start gap-3">
        <BellRing className="mt-0.5 size-4 shrink-0 text-slate-500" />
        <div className="min-w-0 flex-1">
          <p id="push-settings-title" className="text-sm font-semibold text-slate-900">
            Notifications on this device
          </p>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            Show CRM alerts as browser notifications, even when the CRM tab is closed.
          </p>
        </div>
        {availability === undefined || device.isPending ? (
          <LoaderCircle className="size-4 animate-spin text-muted-foreground" />
        ) : (
          <Switch
            aria-label="Notifications on this device"
            checked={enabled}
            disabled={!canToggleDevice}
            onCheckedChange={(checked) => device.mutate(checked)}
          />
        )}
      </div>
      {availability && availability !== 'AVAILABLE' && !enabled ? (
        <p className="text-xs leading-5 text-muted-foreground">
          {pushAvailabilityMessage(availability)}
        </p>
      ) : null}

      <div className="space-y-2 border-t pt-3">
        <p className="text-xs font-medium text-slate-700">Alert types</p>
        {preferences.isPending ? (
          <div className="space-y-2">
            <Skeleton className="h-5 w-full" />
            <Skeleton className="h-5 w-4/5" />
          </div>
        ) : preferences.isError ? (
          <p className="text-xs text-muted-foreground">Alert types could not be loaded.</p>
        ) : types.length === 0 ? (
          <p className="text-xs leading-5 text-muted-foreground">
            Alert types you receive will appear here so you can mute them.
          </p>
        ) : (
          <ul className="max-h-52 space-y-2 overflow-y-auto pr-1">
            {types.map((eventType) => (
              <li key={eventType} className="flex items-center justify-between gap-3">
                <span className="text-sm text-slate-700">{notificationTypeLabel(eventType)}</span>
                <Switch
                  aria-label={`Push for ${notificationTypeLabel(eventType)}`}
                  checked={!muted.has(eventType)}
                  onCheckedChange={(checked) => mute.mutate({ eventType, muted: !checked })}
                />
              </li>
            ))}
          </ul>
        )}
        <p className="text-[11px] leading-4 text-muted-foreground">
          A muted type still shows in the notification centre; it only stops the push.
        </p>
      </div>

      {error ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
    </section>
  );
}
