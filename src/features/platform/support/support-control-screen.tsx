'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import { LifeBuoy, LogOut, ShieldCheck } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { plainAction } from '@/lib/plain-action';
import { formatCountdown, useCountdown } from '@/hooks/use-countdown';
import { createClient } from '@/lib/supabase/client';
import { fetchSupportControl, terminateSupportSession } from '../support-session-api';
import { supportAreaLabel } from './support-areas';

const time = new Intl.DateTimeFormat('en-IN', { timeStyle: 'short' });
const dateTime = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' });

/**
 * What a Business Owner or Client Admin sees while Go Digital Marketing support works in
 * their dealership. The rest of the CRM is closed to everyone until the window ends; from
 * here they can watch what support does and end it early.
 */
export function SupportControlScreen() {
  const router = useRouter();
  const [reason, setReason] = useState('');
  const query = useQuery({
    queryKey: ['support-control'],
    queryFn: ({ signal }) => fetchSupportControl(signal),
    refetchInterval: 15_000,
  });
  const session = query.data?.session ?? null;
  const left = useCountdown(session?.expires_at ?? null);
  const end = useMutation({
    mutationFn: () =>
      terminateSupportSession({
        sessionId: session!.id,
        reason: reason || 'Ended by the dealership',
      }),
    onSuccess: () => {
      router.replace('/');
      router.refresh();
    },
  });

  // The window closed (ended elsewhere or ran out): back to the CRM.
  useEffect(() => {
    if (query.isSuccess && (!session || left === 0)) {
      const timer = window.setTimeout(() => {
        router.replace('/');
        router.refresh();
      }, 1500);
      return () => window.clearTimeout(timer);
    }
  }, [query.isSuccess, session, left, router]);

  const total = session
    ? (new Date(session.expires_at).getTime() - new Date(session.starts_at).getTime()) / 1000
    : 1;

  return (
    <main className="grid min-h-screen place-items-center bg-muted/40 p-6">
      <Card className="w-full max-w-2xl shadow-none">
        <CardHeader>
          <div className="flex items-center gap-3">
            <div className="grid size-10 place-items-center rounded-lg bg-amber-100 text-amber-800">
              <LifeBuoy className="size-5" />
            </div>
            <div>
              <CardTitle>Support session in progress</CardTitle>
              <CardDescription>
                Your CRM is closed to staff while Go Digital Marketing support works on it.
              </CardDescription>
            </div>
          </div>
        </CardHeader>
        <CardContent className="grid gap-5">
          {query.isPending ? (
            <Skeleton className="h-48" />
          ) : query.isError ? (
            <p className="text-sm text-destructive">
              The session could not be loaded. Check again in a moment.
            </p>
          ) : !session ? (
            <p className="flex items-center gap-2 text-sm text-emerald-700">
              <ShieldCheck className="size-4" /> The session has ended. Opening your CRM…
            </p>
          ) : (
            <>
              <div className="grid gap-2">
                <div className="flex items-baseline justify-between">
                  <span className="text-sm text-muted-foreground">Time left</span>
                  <span className="text-2xl font-semibold tabular-nums">
                    {formatCountdown(left)}
                  </span>
                </div>
                <Progress value={Math.max(0, Math.min(100, (left / total) * 100))} />
              </div>
              <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
                <dt className="text-muted-foreground">Dealership</dt>
                <dd>{session.organization_name}</dd>
                <dt className="text-muted-foreground">Requested by</dt>
                <dd>{session.requested_by ?? '—'}</dd>
                <dt className="text-muted-foreground">Approved by</dt>
                <dd>{session.approved_by ?? '—'}</dd>
                <dt className="text-muted-foreground">Window</dt>
                <dd>
                  {dateTime.format(new Date(session.starts_at))} –{' '}
                  {time.format(new Date(session.expires_at))}
                </dd>
                <dt className="text-muted-foreground">Purpose</dt>
                <dd>{session.purpose}</dd>
                <dt className="text-muted-foreground">Allowed</dt>
                <dd className="flex flex-wrap gap-1">
                  {session.permissions.map((permission) => (
                    <Badge key={permission} variant="outline">
                      {supportAreaLabel(permission)}
                    </Badge>
                  ))}
                </dd>
                <dt className="text-muted-foreground">Session ID</dt>
                <dd className="font-mono text-xs">{session.id}</dd>
              </dl>
              <div className="grid gap-2">
                <p className="text-sm font-medium">What support has done</p>
                {query.data?.recent_actions?.length ? (
                  <ul className="divide-y rounded-lg border text-sm">
                    {query.data.recent_actions.map((action) => (
                      <li key={action.id} className="flex justify-between gap-3 px-3 py-2">
                        <span>
                          {plainAction(action.action)}{' '}
                          <span className="text-muted-foreground">· {action.resource_type}</span>
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {time.format(new Date(action.created_at))}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-sm text-muted-foreground">No changes yet.</p>
                )}
              </div>
              <div className="grid gap-2 rounded-lg border p-3">
                <Label htmlFor="support-end-reason">End the session now</Label>
                <Textarea
                  id="support-end-reason"
                  rows={2}
                  maxLength={500}
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                  placeholder="Optional reason, e.g. the issue is fixed"
                />
                {end.isError ? (
                  <p className="text-sm text-destructive">The session could not be ended. Retry.</p>
                ) : null}
                <Button
                  variant="destructive"
                  className="justify-self-start"
                  disabled={end.isPending}
                  onClick={() => end.mutate()}
                >
                  {end.isPending ? 'Ending…' : 'End session'}
                </Button>
              </div>
            </>
          )}
          <Button
            variant="ghost"
            className="justify-self-start"
            onClick={async () => {
              await createClient().auth.signOut({ scope: 'local' });
              router.replace('/login');
            }}
          >
            <LogOut className="size-4" /> Sign out
          </Button>
        </CardContent>
      </Card>
    </main>
  );
}
