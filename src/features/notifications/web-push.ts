'use client';

import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

/**
 * Browser push for notification-centre alerts (migration 202611300005). The browser gets
 * an FCM registration token and registers it with register_push_device; crm-worker sends
 * the pushes. Only public Firebase web settings live here; the service-account key that
 * sends pushes stays on the server.
 *
 * getToken is marked deprecated in favour of Installation-ID messaging, but registration
 * tokens are what the FCM HTTP v1 send API takes, so it is used on purpose.
 */
const firebaseConfig = {
  apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY,
  authDomain: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID
    ? `${process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID}.firebaseapp.com`
    : undefined,
  projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
  messagingSenderId: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID,
  appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID,
};
const vapidKey = process.env.NEXT_PUBLIC_FIREBASE_VAPID_KEY;
const SW_URL = '/firebase-messaging-sw.js';
const SW_SCOPE = '/firebase-cloud-messaging-push-scope';
/** Which signed-in user turned push on in this browser. Not a secret. */
const ENABLED_KEY = 'gdm.webPush.user';

export class PushError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'PushError';
  }
}

export type PushAvailability =
  'UNCONFIGURED' | 'UNSUPPORTED' | 'IOS_ADD_TO_HOME_SCREEN' | 'BLOCKED' | 'AVAILABLE';

export function webPushConfigured() {
  return Boolean(
    firebaseConfig.apiKey &&
    firebaseConfig.projectId &&
    firebaseConfig.messagingSenderId &&
    firebaseConfig.appId &&
    vapidKey,
  );
}

function isIosOutsideHomeScreen() {
  const ios =
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone =
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return ios && !standalone;
}

export async function webPushAvailability(): Promise<PushAvailability> {
  if (!webPushConfigured()) return 'UNCONFIGURED';
  if (typeof window === 'undefined') return 'UNSUPPORTED';
  if (isIosOutsideHomeScreen()) return 'IOS_ADD_TO_HOME_SCREEN';
  if (!('Notification' in window) || !('serviceWorker' in navigator)) return 'UNSUPPORTED';
  const { isSupported } = await import('firebase/messaging');
  if (!(await isSupported().catch(() => false))) return 'UNSUPPORTED';
  if (Notification.permission === 'denied') return 'BLOCKED';
  return 'AVAILABLE';
}

export function webPushEnabledFor(userId: string | null | undefined) {
  if (!userId || typeof window === 'undefined') return false;
  return (
    'Notification' in window &&
    Notification.permission === 'granted' &&
    window.localStorage.getItem(ENABLED_KEY) === userId
  );
}

async function activeRegistration() {
  const registration = await navigator.serviceWorker.register(SW_URL, { scope: SW_SCOPE });
  const worker = registration.installing ?? registration.waiting;
  if (worker && !registration.active) {
    await new Promise<void>((resolve) => {
      const done = () => worker.state === 'activated' && resolve();
      worker.addEventListener('statechange', done);
      done();
    });
  }
  return registration;
}

async function currentToken() {
  const [{ getApps, initializeApp }, { getMessaging, getToken }] = await Promise.all([
    import('firebase/app'),
    import('firebase/messaging'),
  ]);
  const app = getApps()[0] ?? initializeApp(firebaseConfig);
  const messaging = getMessaging(app);
  const token = await getToken(messaging, {
    vapidKey,
    serviceWorkerRegistration: await activeRegistration(),
  }).catch(() => null);
  if (!token) throw new PushError('PUSH_TOKEN_FAILED');
  return { messaging, token };
}

async function register(token: string) {
  const { error } = await createClient().rpc('register_push_device', {
    target_token: token,
    target_user_agent: navigator.userAgent.slice(0, 300),
  });
  if (error) throw new PushError(error.message || 'PUSH_REGISTER_FAILED');
}

/** Asks for permission (must run from a click) and registers this browser. */
export async function enableWebPush(userId: string) {
  const availability = await webPushAvailability();
  if (availability !== 'AVAILABLE') throw new PushError(availability);
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new PushError('BLOCKED');
  const { token } = await currentToken();
  await register(token);
  window.localStorage.setItem(ENABLED_KEY, userId);
}

/** Re-registers on a new visit so a rotated token keeps working. Never prompts. */
export async function refreshWebPush(userId: string) {
  if (!webPushEnabledFor(userId) || (await webPushAvailability()) !== 'AVAILABLE') return;
  const { token } = await currentToken();
  await register(token);
}

/** Stops pushes to this browser; used by the switch and before signing out. */
export async function disableWebPush() {
  if (typeof window === 'undefined') return;
  const wasOn = window.localStorage.getItem(ENABLED_KEY);
  window.localStorage.removeItem(ENABLED_KEY);
  if (!wasOn || !webPushConfigured() || Notification.permission !== 'granted') return;
  const { messaging, token } = await currentToken();
  await createClient().rpc('unregister_push_device', { target_token: token });
  const { deleteToken } = await import('firebase/messaging');
  await deleteToken(messaging).catch(() => undefined);
}

const preferencesSchema = z.object({
  muted: z.array(z.string()),
  received: z.array(z.string()),
  devices: z.coerce.number(),
});
export type NotificationPreferences = z.infer<typeof preferencesSchema>;

export async function fetchNotificationPreferences() {
  const { data, error } = await createClient().rpc('get_notification_preferences');
  if (error) throw new PushError(error.message || 'PREFERENCES_FAILED');
  return preferencesSchema.parse(data);
}

export async function setNotificationMute(eventType: string, muted: boolean) {
  const { error } = await createClient().rpc('set_notification_mute', {
    target_event_type: eventType,
    target_muted: muted,
  });
  if (error) throw new PushError(error.message || 'PREFERENCES_FAILED');
}

const typeLabels: Record<string, string> = {
  LEAD_FIVE_MINUTE_SLA: 'New lead not called within 5 minutes',
  LEAD_SLA_BREACHED: 'Lead past its response time',
  'lead.sent_to_you': 'New customer sent to you',
  FOLLOWUP_UPCOMING: 'Follow-up coming up',
  FOLLOWUP_DUE: 'Follow-up due now',
  CUSTOMER_DATE_REMINDER: 'Customer birthday or anniversary',
  'vehicle_catalog.reviewed': 'Vehicle catalog review result',
};

export function notificationTypeLabel(eventType: string) {
  if (typeLabels[eventType]) return typeLabels[eventType];
  const words = eventType.replace(/[._]+/g, ' ').trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const messages: Record<string, string> = {
  UNCONFIGURED: 'Browser notifications are not set up for this CRM yet.',
  UNSUPPORTED: 'This browser cannot show CRM notifications.',
  IOS_ADD_TO_HOME_SCREEN:
    'On iPhone or iPad, tap Share, then Add to Home Screen, open the CRM from there and turn this on (iOS 16.4 or later).',
  BLOCKED:
    'Notifications are blocked for this site. Allow them in the browser’s site settings, then try again.',
  PUSH_TOKEN_FAILED: 'The browser could not register for notifications. Try again.',
  TOO_MANY_NOTIFICATION_MUTES: 'You can mute up to 100 alert types.',
};

export function pushAvailabilityMessage(availability: PushAvailability) {
  return messages[availability] ?? '';
}

export function webPushMessage(error: unknown) {
  const code = error instanceof PushError ? error.code : '';
  return messages[code] ?? 'Notification settings could not be saved. Try again.';
}
