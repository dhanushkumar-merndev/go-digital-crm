'use client';

import { useQuery } from '@tanstack/react-query';
import { Building2, KeyRound, Lock, LockOpen, MailPlus } from 'lucide-react';
import Link from 'next/link';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { StatusBadge } from '@/components/shared/status-badge';
import { DealershipDetailSkeleton } from '@/components/skeletons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { fetchBusinessOwnerDetail } from './business-owner-api';
import { OwnerAccountBadge, useOwnerActions } from './business-owner-workspace';

const dateTime = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
const when = (value: string | null | undefined) => (value ? dateTime.format(new Date(value)) : '—');

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm font-medium">{children}</dd>
    </div>
  );
}

/** Audit actions read as sentences, not keys. */
const historyLabels: Record<string, string> = {
  'tenant.owner_provisioned': 'Dealership and owner created',
  'tenant.owner_invite_resent': 'Invite sent again',
  'security.password_reset_sent': 'Password reset emailed',
  'security.account_locked': 'Account locked',
  'security.account_unlocked': 'Account unlocked',
  'security.login_unlocked': 'Sign-in pause cleared',
};

export function BusinessOwnerDetailWorkspace({ userId }: { userId: string }) {
  const query = useQuery({
    queryKey: ['platform-business-owner-detail', userId],
    queryFn: ({ signal }) => fetchBusinessOwnerDetail(userId, signal),
  });
  const actions = useOwnerActions();

  if (query.isPending) return <DealershipDetailSkeleton />;
  if (query.isError || !query.data)
    return (
      <PageShell>
        <ErrorState
          title="Business Owner is unavailable"
          description="The owner may have been removed, or you need to sign in again."
          onRetry={() => void query.refetch()}
          action={
            <Button asChild size="sm" variant="ghost">
              <Link href="/super-admin/business-owners">Back to Business Owners</Link>
            </Button>
          }
        />
      </PageShell>
    );

  const { profile, account, organization, roles, sessions, history } = query.data;
  const target = { id: profile.id, full_name: profile.full_name, email: profile.email };
  const locked = account.status === 'LOCKED';

  return (
    <PageShell>
      <PageHeader
        title={profile.full_name}
        description={profile.email}
        meta={
          <OwnerAccountBadge
            status={account.status}
            temporarilyLocked={account.temporarily_locked}
          />
        }
        actions={
          <div className="flex flex-wrap gap-2">
            {organization ? (
              <Button asChild variant="outline">
                <Link href={`/super-admin/dealerships/${organization.id}`}>
                  <Building2 className="size-4" />
                  Dealership
                </Link>
              </Button>
            ) : null}
            {account.status === 'INVITED' ? (
              <Button
                variant="outline"
                disabled={actions.pending}
                onClick={() => actions.resendInvite(target)}
              >
                <MailPlus className="size-4" />
                Resend invite
              </Button>
            ) : (
              <Button
                variant="outline"
                disabled={actions.pending || locked}
                onClick={() => actions.sendReset(target)}
              >
                <KeyRound className="size-4" />
                Send password reset
              </Button>
            )}
            {locked || account.temporarily_locked ? (
              <Button variant="outline" onClick={() => actions.unlock(target)}>
                <LockOpen className="size-4" />
                Unlock
              </Button>
            ) : (
              <Button variant="destructive" onClick={() => actions.lock(target)}>
                <Lock className="size-4" />
                Lock account
              </Button>
            )}
          </div>
        }
      />

      <div className="grid gap-5 lg:grid-cols-2">
        <SectionCard title="Account">
          <dl className="grid grid-cols-2 gap-4">
            <Fact label="Phone">{profile.phone ?? '—'}</Fact>
            <Fact label="Authenticator code">
              {account.mfa_enrolled ? (
                <Badge variant="success">Enrolled</Badge>
              ) : (
                <Badge variant="warning">Not enrolled</Badge>
              )}
            </Fact>
            <Fact label="Invited">{when(account.invited_at)}</Fact>
            <Fact label="Email confirmed">{when(account.email_confirmed_at)}</Fact>
            <Fact label="Last sign-in">{when(account.last_sign_in_at)}</Fact>
            <Fact label="Created">{when(profile.created_at)}</Fact>
          </dl>
          <p className="mt-4 text-xs text-muted-foreground">
            Passwords and authenticator secrets are never shown to anyone, including Super Admins.
          </p>
        </SectionCard>
        <SectionCard title="Dealership">
          {organization ? (
            <dl className="grid grid-cols-2 gap-4">
              <Fact label="Name">
                <Link
                  className="text-blue-700 hover:underline"
                  href={`/super-admin/dealerships/${organization.id}`}
                >
                  {organization.name}
                </Link>
              </Fact>
              <Fact label="Dealership status">
                <StatusBadge value={organization.status} />
              </Fact>
              <Fact label="Slug">
                <span className="font-mono text-xs">{organization.slug}</span>
              </Fact>
              <Fact label="Primary owner">{organization.primary_owner ? 'Yes' : 'No'}</Fact>
              <div className="col-span-2">
                <Fact label="Roles">
                  <div className="mt-1 flex flex-wrap gap-1">
                    {roles.map((role) => (
                      <Badge
                        key={`${role.role_key}-${role.data_scope}`}
                        variant={role.active ? 'secondary' : 'outline'}
                      >
                        {role.name} · {role.data_scope.replaceAll('_', ' ').toLowerCase()}
                      </Badge>
                    ))}
                  </div>
                </Fact>
              </div>
            </dl>
          ) : (
            <EmptyState
              title="No dealership"
              description="This user is not linked to a dealership."
            />
          )}
        </SectionCard>
      </div>

      <SectionCard
        title="Signed-in sessions"
        description="Locking the account ends all of them."
        flush
      >
        {sessions.length ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Started</TableHead>
                <TableHead>Last refreshed</TableHead>
                <TableHead>Assurance</TableHead>
                <TableHead>Device</TableHead>
                <TableHead>IP</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {sessions.map((session) => (
                <TableRow key={session.id}>
                  <TableCell className="whitespace-nowrap">{when(session.created_at)}</TableCell>
                  <TableCell className="whitespace-nowrap">{when(session.refreshed_at)}</TableCell>
                  <TableCell>{session.aal === 'aal2' ? 'MFA verified' : 'Password only'}</TableCell>
                  <TableCell className="max-w-72 truncate text-xs text-muted-foreground">
                    {session.user_agent || '—'}
                  </TableCell>
                  <TableCell className="font-mono text-xs">{session.ip ?? '—'}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : (
          <EmptyState
            title="No active sessions"
            description="This owner is signed out everywhere."
          />
        )}
      </SectionCard>

      <SectionCard
        title="Account history"
        description="Invites, resets and locks, newest first."
        flush
      >
        {history.length ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>When</TableHead>
                <TableHead>What</TableHead>
                <TableHead>By</TableHead>
                <TableHead>Detail</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {history.map((event) => (
                <TableRow key={event.id}>
                  <TableCell className="whitespace-nowrap">{when(event.created_at)}</TableCell>
                  <TableCell>{historyLabels[event.action] ?? event.action}</TableCell>
                  <TableCell>{event.actor ?? 'System'}</TableCell>
                  <TableCell className="max-w-96 truncate text-xs text-muted-foreground">
                    {typeof event.metadata?.reason === 'string'
                      ? event.metadata.reason
                      : typeof event.metadata?.result === 'string'
                        ? `Email ${String(event.metadata.result).toLowerCase()}`
                        : '—'}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : (
          <EmptyState title="No history yet" description="Account actions appear here." />
        )}
      </SectionCard>
      {actions.dialog}
    </PageShell>
  );
}
