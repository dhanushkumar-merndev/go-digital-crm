'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useWorkspaceSession } from '@/components/providers/workspace-session-provider';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useVoiceDesk } from '@/features/calling/voice-desk-provider';
import {
  isLiveCallStatus,
  liveCallQueryKeyRoot,
  type LiveCall,
} from '@/features/calls/live-call-status';
import { createClient, hasSupabaseConfig } from '@/lib/supabase/client';
import { idleState, readLastActivity, writeLastActivity } from './idle-sign-out';

/** Signs out at the end of the session, and when nobody has used any tab for the chosen time. */
export function SessionExpiryGuard() {
  const session = useWorkspaceSession();
  const queryClient = useQueryClient();
  const router = useRouter();
  const desk = useVoiceDesk();
  const deskCall = ['ringing_you', 'dialing_customer', 'connected'].includes(
    desk?.call?.state ?? '',
  );
  const leaving = useRef(false);
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);
  const expiresAtText = session?.sessionExpiresAt ?? null;
  const idleMinutes = session?.idleMinutes ?? 0;
  const activityKey = session ? `${session.userId}:${expiresAtText}` : null;

  const signOut = useCallback(
    (reason: 'session-expired' | 'idle') => {
      if (leaving.current) return;
      leaving.current = true;
      queryClient.clear();
      void createClient()
        .auth.signOut({ scope: 'local' })
        .finally(() => {
          router.replace(`/login?reason=${reason}`);
          router.refresh();
        });
    },
    [queryClient, router],
  );

  useEffect(() => {
    if (!expiresAtText || !hasSupabaseConfig()) return;
    const expiresAt = Date.parse(expiresAtText);
    if (!Number.isFinite(expiresAt)) return;

    const expireSession = () => {
      if (Date.now() >= expiresAt) signOut('session-expired');
    };
    const timer = window.setTimeout(expireSession, Math.max(0, expiresAt - Date.now()));
    const checkVisibleSession = () => {
      if (document.visibilityState === 'visible') expireSession();
    };
    document.addEventListener('visibilitychange', checkVisibleSession);

    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', checkVisibleSession);
    };
  }, [expiresAtText, signOut]);

  useEffect(() => {
    if (!idleMinutes || !activityKey || !hasSupabaseConfig()) return;
    let last = readLastActivity(activityKey) ?? Date.now();
    let written = 0;
    const touch = () => {
      const now = Date.now();
      // While the warning shows, only its button counts: a nudged mouse is not a person.
      if (idleState(lastSeen(), idleMinutes, now).kind !== 'active') return;
      last = now;
      if (now - written > 10_000) {
        written = now;
        writeLastActivity(activityKey, now);
      }
    };
    const lastSeen = () => Math.max(last, readLastActivity(activityKey) ?? 0);
    const onCall = () =>
      deskCall ||
      queryClient
        .getQueriesData<LiveCall | null>({ queryKey: liveCallQueryKeyRoot })
        .some(([, call]) => call && isLiveCallStatus(call.status));
    const check = () => {
      if (onCall()) {
        last = Date.now();
        writeLastActivity(activityKey, last);
      }
      const state = idleState(lastSeen(), idleMinutes);
      if (state.kind === 'expired') signOut('idle');
      else setSecondsLeft(state.kind === 'warning' ? Math.ceil(state.left / 1000) : null);
    };
    writeLastActivity(activityKey, last);
    check();
    const timer = window.setInterval(check, 1000);
    const events = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'] as const;
    for (const name of events) window.addEventListener(name, touch, { passive: true });
    document.addEventListener('visibilitychange', check);
    return () => {
      window.clearInterval(timer);
      for (const name of events) window.removeEventListener(name, touch);
      document.removeEventListener('visibilitychange', check);
      setSecondsLeft(null);
    };
  }, [activityKey, deskCall, idleMinutes, queryClient, signOut]);

  if (secondsLeft === null || !activityKey) return null;
  const stay = () => {
    writeLastActivity(activityKey);
    setSecondsLeft(null);
  };
  return (
    <Dialog open onOpenChange={(open) => !open && stay()}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>Are you still there?</DialogTitle>
          <DialogDescription>
            Nobody has used the CRM here for a while. You are signed out in {secondsLeft}{' '}
            {secondsLeft === 1 ? 'second' : 'seconds'}. Anything not saved is lost.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => signOut('idle')}>
            Sign out now
          </Button>
          <Button onClick={stay}>Stay signed in</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
