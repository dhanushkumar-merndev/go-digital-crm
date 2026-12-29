'use client';

import { createContext, useContext } from 'react';
import type { RoleKey } from '@/config/navigation/types';

export type WorkspaceSession = {
  userId: string;
  organizationId: string | null;
  roleKey: RoleKey;
  dataScope: string | null;
  scopeKey: string;
  permissions: readonly string[];
  displayName: string;
  email: string | null;
  /** Set by whoever manages users; read-only for the user (rung first on click-to-call). */
  phone: string | null;
  avatarObjectFileId: string | null;
  profileVersion: number;
  organizationName: string | null;
  workspaceName: string | null;
  sessionExpiresAt: string | null;
  /** Minutes without use after which the website signs out; 0 is off. */
  idleMinutes?: number;
  /** Set only inside a support session: things that need more than database settings are hidden. */
  support?: boolean;
  sessionPolicy: 'STANDARD_7_DAYS' | 'SENSITIVE_3_HOURS' | null;
};

const WorkspaceSessionContext = createContext<WorkspaceSession | null>(null);

export function WorkspaceSessionProvider({
  session,
  children,
}: {
  session: WorkspaceSession | null;
  children: React.ReactNode;
}) {
  return (
    <WorkspaceSessionContext.Provider value={session}>{children}</WorkspaceSessionContext.Provider>
  );
}

export function useWorkspaceSession() {
  return useContext(WorkspaceSessionContext);
}

export function hasWorkspacePermission(session: WorkspaceSession | null, permission: string) {
  return session?.permissions.includes(permission) ?? false;
}

export function workspaceQueryScope(session: WorkspaceSession | null) {
  return [
    session?.organizationId ?? 'no-organization',
    session?.userId ?? 'no-user',
    session?.scopeKey ?? 'no-scope',
  ] as const;
}

/** Settings every branch shares are view only for an admin of one or selected branches. */
export function useHasAllBranches() {
  const scope = useWorkspaceSession()?.dataScope;
  return scope === 'ALL_BRANCHES' || scope === 'ORGANIZATION';
}
