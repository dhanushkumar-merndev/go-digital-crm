'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { LogOut, MonitorSmartphone } from 'lucide-react';
import { useState } from 'react';
import { z } from 'zod';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { createClient } from '@/lib/supabase/client';

const sessionSchema = z.object({
  id: z.uuid(),
  created_at: z.string(),
  last_seen_at: z.string(),
  user_agent: z.string(),
  ip: z.string().nullable(),
  mfa: z.boolean(),
  current: z.boolean(),
});
type UserSession = z.infer<typeof sessionSchema>;

async function fetchSessions(userId: string | null, signal?: AbortSignal) {
  const request = createClient().rpc('get_user_sessions', { target_user_id: userId });
  const { data, error } = signal ? await request.abortSignal(signal) : await request;
  if (error) throw error;
  return z.array(sessionSchema).parse(data ?? []);
}

async function revokeSession(sessionId: string) {
  const { error } = await createClient().rpc('revoke_user_session', {
    target_session_id: sessionId,
  });
  if (error) throw error;
}

/** "Chrome on Windows" from a user agent, without a parsing library. */
function deviceLabel(agent: string) {
  if (!agent) return 'Unknown device';
  const browser = /Edg\//.test(agent)
    ? 'Edge'
    : /Chrome\//.test(agent)
      ? 'Chrome'
      : /Firefox\//.test(agent)
        ? 'Firefox'
        : /Safari\//.test(agent)
          ? 'Safari'
          : /okhttp|Expo|ReactNative/i.test(agent)
            ? 'Mobile app'
            : 'Browser';
  const system = /Android/.test(agent)
    ? 'Android'
    : /iPhone|iPad|iOS/.test(agent)
      ? 'iOS'
      : /Windows/.test(agent)
        ? 'Windows'
        : /Mac OS X|Macintosh/.test(agent)
          ? 'macOS'
          : /Linux/.test(agent)
            ? 'Linux'
            : '';
  return system ? `${browser} on ${system}` : browser;
}

function when(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? '—'
    : new Intl.DateTimeFormat('en-IN', {
        day: '2-digit',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'Asia/Kolkata',
      }).format(date);
}

/**
 * Signed-in devices for a user, with Sign out per device. `userId` null means the viewer's
 * own sessions; another user's need user.manage and a higher authority (checked in the DB).
 */
export function UserSessionsCard({
  userId = null,
  scopeKey,
  title = 'Signed-in devices',
}: {
  userId?: string | null;
  /** Tenant/user scope for the query key. */
  scopeKey: readonly unknown[];
  title?: string;
}) {
  const queryClient = useQueryClient();
  const [all, setAll] = useState(false);
  const queryKey = ['user-sessions', ...scopeKey, userId ?? 'self'] as const;
  const sessions = useQuery({
    queryKey,
    queryFn: ({ signal }) => fetchSessions(userId, signal),
  });
  const revoke = useMutation({
    mutationFn: revokeSession,
    onSuccess: () => queryClient.invalidateQueries({ queryKey }),
  });

  return (
    <Card className="shadow-none">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <MonitorSmartphone className="size-4" />
          {title}
        </CardTitle>
        <CardDescription>
          Each browser or phone that is signed in. Signing a device out ends its access on its next
          request.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {sessions.isPending ? (
          <div className="space-y-2">
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-full" />
          </div>
        ) : sessions.isError ? (
          <div className="flex items-center justify-between gap-3 text-sm text-destructive">
            Signed-in devices could not be loaded.
            <Button size="sm" variant="outline" onClick={() => void sessions.refetch()}>
              Retry
            </Button>
          </div>
        ) : sessions.data.length === 0 ? (
          <p className="text-sm text-muted-foreground">No signed-in devices.</p>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Device</TableHead>
                  <TableHead>IP</TableHead>
                  <TableHead>Signed in</TableHead>
                  <TableHead>Last active</TableHead>
                  <TableHead className="text-right">Action</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {(all ? sessions.data : sessions.data.slice(0, 5)).map((session: UserSession) => (
                  <TableRow key={session.id}>
                    <TableCell className="font-medium" title={session.user_agent}>
                      <span className="flex flex-wrap items-center gap-2">
                        {deviceLabel(session.user_agent)}
                        {session.current && <Badge variant="info">This device</Badge>}
                        {session.mfa && <Badge variant="success">MFA</Badge>}
                      </span>
                    </TableCell>
                    <TableCell className="font-mono text-xs text-muted-foreground">
                      {session.ip ?? '—'}
                    </TableCell>
                    <TableCell className="text-xs">{when(session.created_at)}</TableCell>
                    <TableCell className="text-xs">{when(session.last_seen_at)}</TableCell>
                    <TableCell className="text-right">
                      {!session.current && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={revoke.isPending}
                          onClick={() => revoke.mutate(session.id)}
                        >
                          <LogOut className="size-3.5" />
                          Sign out
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            {sessions.data.length > 5 ? (
              <Button size="sm" variant="ghost" className="mt-2" onClick={() => setAll(!all)}>
                {all ? 'Show fewer' : `Show all ${sessions.data.length}`}
              </Button>
            ) : null}
          </div>
        )}
        {revoke.isError && (
          <p className="mt-2 text-sm text-destructive">That device could not be signed out.</p>
        )}
      </CardContent>
    </Card>
  );
}
