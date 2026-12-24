'use client';

import {
  CalendarOff,
  KeyRound,
  LogOut,
  MailPlus,
  MoreHorizontal,
  Pencil,
  ShieldOff,
  UserCheck,
  UserX,
} from 'lucide-react';
import { useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ReasonDialog } from '@/features/platform/reason-dialog';
import { HandoverDialog } from './handover-dialog';
import { StaffLeaveDialog } from './staff-leave-dialog';
import {
  resetUserMfa,
  revokeUserSessions,
  sendUserAccessEmail,
  updateTenantUser,
  UserAdministrationError,
  type UserAdministrationMode,
  type UserAdministrationRecord,
} from './user-workspace-api';

export type UserAccessAction =
  | 'password_reset'
  | 'resend_invite'
  | 'reset_mfa'
  | 'revoke_sessions'
  | 'leave'
  | 'disable'
  | 'enable';

/**
 * The row menu on Users (§54.6 §19): edit, the access actions the account's state allows,
 * and disable / enable. Every action is re-checked by the server against the
 * administrator's authority and branch scope.
 */
export function UserRowActions({
  record,
  canSetLeave,
  onEdit,
  onAction,
}: {
  record: UserAdministrationRecord;
  canSetLeave: boolean;
  onEdit: () => void;
  onAction: (action: UserAccessAction) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          size="icon"
          variant="ghost"
          className="size-8"
          aria-label={`Actions for ${record.full_name}`}
        >
          <MoreHorizontal className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuItem onSelect={onEdit}>
          <Pencil className="size-4" /> Edit role, scope and team
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {record.active ? (
          record.invited ? (
            <DropdownMenuItem onSelect={() => onAction('resend_invite')}>
              <MailPlus className="size-4" /> Resend invitation
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem onSelect={() => onAction('password_reset')}>
              <KeyRound className="size-4" /> Send password reset
            </DropdownMenuItem>
          )
        ) : null}
        {record.mfa_enrolled ? (
          <DropdownMenuItem onSelect={() => onAction('reset_mfa')}>
            <ShieldOff className="size-4" /> Reset MFA
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem onSelect={() => onAction('revoke_sessions')}>
          <LogOut className="size-4" /> Sign out everywhere
        </DropdownMenuItem>
        {record.active && canSetLeave ? (
          <DropdownMenuItem onSelect={() => onAction('leave')}>
            <CalendarOff className="size-4" /> Set leave
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuSeparator />
        {record.active ? (
          <DropdownMenuItem
            className="text-red-600 focus:text-red-700"
            onSelect={() => onAction('disable')}
          >
            <UserX className="size-4" /> Disable user
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem onSelect={() => onAction('enable')}>
            <UserCheck className="size-4" /> Enable user
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const copy: Record<
  Exclude<UserAccessAction, 'leave'>,
  { title: string; confirm: string; destructive?: boolean; describe: (name: string) => string }
> = {
  password_reset: {
    title: 'Send a password reset',
    confirm: 'Send reset email',
    describe: (name) =>
      `${name} gets an email with a one-time link to choose a new password. You never see the password.`,
  },
  resend_invite: {
    title: 'Resend the invitation',
    confirm: 'Resend invitation',
    describe: (name) =>
      `${name} has not accepted the first invitation. A new link replaces the old one.`,
  },
  reset_mfa: {
    title: 'Reset MFA',
    confirm: 'Reset MFA',
    destructive: true,
    describe: (name) =>
      `${name}'s authenticator is removed and every session ends. At the next sign-in they scan a new QR code. Do this only after confirming who is asking.`,
  },
  revoke_sessions: {
    title: 'Sign out everywhere',
    confirm: 'Sign out',
    describe: (name) => `${name} is signed out on every browser and phone and must sign in again.`,
  },
  disable: {
    title: 'Disable user',
    confirm: 'Disable user',
    destructive: true,
    describe: (name) =>
      `${name} can no longer sign in. Their leads, calls and history stay; you can enable them again later.`,
  },
  enable: {
    title: 'Enable user',
    confirm: 'Enable user',
    describe: (name) => `${name} can sign in again with their existing role and scope.`,
  },
};

const errorText: Record<string, string> = {
  PERMISSION_DENIED: 'You cannot manage this user: they are outside your scope or authority.',
  INVITE_ALREADY_ACCEPTED: 'This user already set a password. Send a password reset instead.',
  ACCOUNT_LOCKED: 'Clear the sign-in lock first (Edit → Clear sign-in lock).',
  USER_DISABLED: 'Enable the user before sending them a link.',
  RATE_LIMITED: 'A reset email went out less than a minute ago. Wait and try again.',
  EMAIL_NOT_SENT: 'The email could not be sent. Check the email provider and try again.',
  STALE_USER_VERSION: 'Someone changed this user meanwhile. Refresh and try again.',
};

function describeError(error: unknown) {
  const code = error instanceof UserAdministrationError ? error.code : '';
  return (
    errorText[code] ??
    (error instanceof Error && error.message ? error.message : 'The action failed. Try again.')
  );
}

type ActionDialogProps = {
  action: UserAccessAction;
  record: UserAdministrationRecord;
  mode: UserAdministrationMode;
  onClose: () => void;
  onDone: (message: string) => void;
};

export function UserAccessActionDialog({ action, ...props }: ActionDialogProps) {
  if (action === 'leave') return <LeaveAction {...props} />;
  return <AccessActionDialog action={action} {...props} />;
}

function LeaveAction({ record, onClose, onDone }: Omit<ActionDialogProps, 'action'>) {
  const [handover, setHandover] = useState(false);
  return handover ? (
    <HandoverDialog
      userId={record.id}
      userName={record.full_name}
      onClose={onClose}
      onDone={onDone}
    />
  ) : (
    <StaffLeaveDialog
      userId={record.id}
      userName={record.full_name}
      onClose={onClose}
      onHandover={() => setHandover(true)}
    />
  );
}

function AccessActionDialog({
  action,
  record,
  mode,
  onClose,
  onDone,
}: Omit<ActionDialogProps, 'action'> & { action: Exclude<UserAccessAction, 'leave'> }) {
  const [error, setError] = useState<string | null>(null);
  const text = copy[action];

  async function run(reason: string) {
    switch (action) {
      case 'password_reset':
      case 'resend_invite':
        await sendUserAccessEmail({
          userId: record.id,
          action,
          mode,
          requestId: crypto.randomUUID(),
        });
        return action === 'password_reset'
          ? `Password reset sent to ${record.email}`
          : `Invitation re-sent to ${record.email}`;
      case 'reset_mfa': {
        await resetUserMfa(record.id, reason, mode);
        return `MFA reset for ${record.full_name}`;
      }
      case 'revoke_sessions': {
        const result = await revokeUserSessions(record.id, mode);
        return `${record.full_name} signed out of ${result.sessions_revoked} session${result.sessions_revoked === 1 ? '' : 's'}`;
      }
      case 'disable':
      case 'enable':
        await updateTenantUser({
          mode,
          userId: record.id,
          expectedVersion: record.version,
          requestId: crypto.randomUUID(),
          fullName: record.full_name,
          phone: record.phone ?? '',
          employeeId: record.employee_id ?? '',
          roleId: record.role_id,
          dataScope: record.data_scope,
          scopeBranchId: record.scope_branch_id,
          selectedBranchIds: record.selected_branch_ids,
          teamIds: record.teams.map((team) => team.id),
          active: action === 'enable',
          mfaRequired: record.mfa_required,
        });
        return action === 'enable'
          ? `${record.full_name} can sign in again`
          : `${record.full_name} is disabled`;
    }
  }

  const [pending, setPending] = useState(false);
  async function confirm(reason: string) {
    setError(null);
    setPending(true);
    try {
      onDone(await run(reason));
    } catch (caught) {
      setError(describeError(caught));
    } finally {
      setPending(false);
    }
  }

  // Resetting MFA is the one action whose reason is stored with the audit row.
  if (action === 'reset_mfa')
    return (
      <ReasonDialog
        open
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
        title={text.title}
        description={text.describe(record.full_name)}
        confirmLabel={text.confirm}
        pendingLabel="Working…"
        destructive
        error={error}
        onConfirm={confirm}
      />
    );
  // Disabling someone first asks who takes over their open work. Client Admins hold none.
  if (action === 'disable' && mode === 'USER_ADMIN')
    return (
      <HandoverDialog
        userId={record.id}
        userName={record.full_name}
        disable={() => run('')}
        errorMessage={describeError}
        onClose={onClose}
        onDone={onDone}
      />
    );
  return (
    <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>{text.title}</DialogTitle>
          <DialogDescription>{text.describe(record.full_name)}</DialogDescription>
        </DialogHeader>
        {error ? (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={pending} onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            variant={text.destructive ? 'destructive' : 'default'}
            disabled={pending}
            onClick={() => void confirm('')}
          >
            {pending ? 'Working…' : text.confirm}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
