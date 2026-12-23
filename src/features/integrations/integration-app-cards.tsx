'use client';

import { ChevronRight } from 'lucide-react';
import { StatusBadge } from '@/components/shared/status-badge';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import {
  maskIdentifier,
  metaForProvider,
  providerCategoryLabels,
  type ProviderCategory,
} from './integration-provider-meta';
import type { IntegrationRecord, IntegrationScopeMode } from './integration-workspace-api';

/** Where a new connection was started: which app, for which branches. */
export type ConnectStart = {
  providerKey: string;
  scopeMode: IntegrationScopeMode;
  branchIds: string[];
  branchName?: string;
};

type Branch = { id: string; name: string };

const needsAttention = (record: IntegrationRecord) =>
  Boolean(record.last_error_code) || ['ERROR', 'DISCONNECTED'].includes(record.status);
/** A sign-in someone started at the provider and never finished. */
const unfinished = (record: IntegrationRecord) =>
  ['PENDING', 'AUTHORIZING'].includes(record.status);
const allBranches = (record: IntegrationRecord) => record.scope_mode === 'ALL_BRANCHES';

function coverage(records: IntegrationRecord[], branches: Branch[]) {
  if (records.some(allBranches)) return 'All branches';
  const covered = branches.filter((branch) =>
    records.some((record) => record.mapped_branch_ids.includes(branch.id)),
  );
  if (covered.length === 1) return covered[0].name;
  return `${covered.length} of ${branches.length} branches`;
}

/** Every app the CRM can connect to. Pressing one shows it branch by branch. */
export function IntegrationAppCards({
  providers,
  records,
  branches,
  onOpen,
}: {
  providers: ReadonlyArray<{ value: string; label: string }>;
  records: IntegrationRecord[];
  branches: Branch[];
  onOpen: (providerKey: string) => void;
}) {
  return (
    <div className="space-y-6">
      {(Object.keys(providerCategoryLabels) as ProviderCategory[]).map((category) => {
        const apps = providers.filter((app) => metaForProvider(app.value).category === category);
        if (!apps.length) return null;
        return (
          <section key={category} aria-label={providerCategoryLabels[category]}>
            <h2 className="mb-2.5 text-sm font-semibold text-heading">
              {providerCategoryLabels[category]}
            </h2>
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {apps.map((app) => {
                const { icon: Icon, summary } = metaForProvider(app.value);
                const own = records.filter((record) => record.provider_key === app.value);
                const working = own.filter((record) => record.status === 'CONNECTED');
                const broken = own.filter(needsAttention).length;
                return (
                  <button
                    key={app.value}
                    type="button"
                    onClick={() => onOpen(app.value)}
                    className="group flex flex-col rounded-lg border border-slate-200/90 bg-white p-4 text-left transition-colors hover:border-blue-300 hover:bg-blue-50/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                  >
                    <span className="flex w-full items-start gap-3">
                      <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-blue-50 text-blue-700">
                        <Icon className="size-4" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm font-semibold text-heading">
                          {app.label}
                        </span>
                        <span className="mt-0.5 block text-xs text-muted-foreground">
                          {summary}
                        </span>
                      </span>
                      <ChevronRight className="mt-0.5 size-4 shrink-0 text-slate-400 group-hover:text-blue-700" />
                    </span>
                    <span className="mt-auto flex w-full flex-wrap items-center gap-2 pt-3">
                      {working.length ? (
                        <>
                          <Badge variant="success">Connected</Badge>
                          <span className="text-xs text-muted-foreground">
                            {coverage(working, branches)}
                          </span>
                        </>
                      ) : broken ? null : (
                        <Badge variant="secondary">Not connected</Badge>
                      )}
                      {broken ? (
                        <Badge variant="destructive">
                          {broken === 1 ? 'Needs attention' : `${broken} need attention`}
                        </Badge>
                      ) : null}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
        );
      })}
    </div>
  );
}

/** One app, branch by branch: what is connected, and a Connect button where nothing is. */
export function IntegrationAppSheet({
  providerKey,
  label,
  records,
  branches,
  canManage,
  canUseAllBranches,
  onClose,
  onOpenConnection,
  onConnect,
}: {
  providerKey: string;
  label: string;
  records: IntegrationRecord[];
  branches: Branch[];
  canManage: boolean;
  canUseAllBranches: boolean;
  onClose: () => void;
  onOpenConnection: (record: IntegrationRecord) => void;
  onConnect: (start: ConnectStart) => void;
}) {
  const finished = records.filter((record) => !unfinished(record));
  const shared = finished.filter(allBranches);
  const waiting = records.length - finished.length;
  const unassigned = finished.filter(
    (record) => !allBranches(record) && !record.mapped_branch_ids.length,
  );
  const sharedWorks = shared.some((record) => record.status === 'CONNECTED');

  const connection = (record: IntegrationRecord) => (
    <li key={record.id} className="flex items-center justify-between gap-3">
      <span className="min-w-0">
        <span className="block truncate text-sm">{record.display_name}</span>
        <span className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <StatusBadge value={needsAttention(record) ? 'Needs attention' : record.status} />
          {record.external_account_id ? maskIdentifier(record.external_account_id) : null}
        </span>
      </span>
      <Button size="sm" variant="outline" onClick={() => onOpenConnection(record)}>
        Open
      </Button>
    </li>
  );

  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" className="flex w-full flex-col gap-0 p-0 sm:max-w-lg">
        <SheetHeader className="border-b px-6 py-4 pr-12">
          <SheetTitle>{label}</SheetTitle>
          <SheetDescription>
            {metaForProvider(providerKey).summary}. Use one account for every branch, or a separate
            account for each.
          </SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto bg-slate-50/40 px-6 py-5">
          <section aria-label="All branches" className="rounded-lg border bg-white p-4">
            <div className="flex items-center justify-between gap-3">
              <h3 className="text-sm font-semibold text-heading">All branches</h3>
              {canManage && canUseAllBranches ? (
                <Button
                  size="sm"
                  variant={shared.length ? 'ghost' : 'default'}
                  onClick={() =>
                    onConnect({ providerKey, scopeMode: 'ALL_BRANCHES', branchIds: [] })
                  }
                >
                  {shared.length ? 'Add another' : 'Connect'}
                </Button>
              ) : null}
            </div>
            {shared.length ? (
              <ul className="mt-3 space-y-3">{shared.map(connection)}</ul>
            ) : (
              <p className="mt-1 text-xs text-muted-foreground">
                {canUseAllBranches
                  ? 'One account shared by every branch.'
                  : 'Not connected. Only an admin of all branches can connect this.'}
              </p>
            )}
          </section>
          {branches.map((branch) => {
            const own = finished.filter(
              (record) => !allBranches(record) && record.mapped_branch_ids.includes(branch.id),
            );
            return (
              <section
                key={branch.id}
                aria-label={branch.name}
                className="rounded-lg border bg-white p-4"
              >
                <div className="flex items-center justify-between gap-3">
                  <h3 className="text-sm font-semibold text-heading">{branch.name}</h3>
                  {canManage ? (
                    <Button
                      size="sm"
                      variant={own.length ? 'ghost' : sharedWorks ? 'outline' : 'default'}
                      onClick={() =>
                        onConnect({
                          providerKey,
                          scopeMode: 'ONE_BRANCH',
                          branchIds: [branch.id],
                          branchName: branch.name,
                        })
                      }
                    >
                      {own.length
                        ? 'Add another'
                        : sharedWorks
                          ? 'Use a separate account'
                          : 'Connect'}
                    </Button>
                  ) : null}
                </div>
                {own.length ? (
                  <ul className="mt-3 space-y-3">{own.map(connection)}</ul>
                ) : (
                  <p className="mt-1 text-xs text-muted-foreground">
                    {sharedWorks ? 'Uses the all-branches account' : 'Not connected'}
                  </p>
                )}
              </section>
            );
          })}
          {unassigned.length ? (
            <section aria-label="No branch chosen" className="rounded-lg border bg-white p-4">
              <h3 className="text-sm font-semibold text-heading">No branch chosen yet</h3>
              <p className="mt-1 text-xs text-muted-foreground">
                Open it and use Map assets to choose the branch.
              </p>
              <ul className="mt-3 space-y-3">{unassigned.map(connection)}</ul>
            </section>
          ) : null}
          {canManage && branches.length > 2 ? (
            <Button
              variant="link"
              size="sm"
              className="px-0"
              onClick={() =>
                onConnect({ providerKey, scopeMode: 'SELECTED_BRANCHES', branchIds: [] })
              }
            >
              Connect one account for some branches
            </Button>
          ) : null}
          {waiting ? (
            <p className="text-xs text-muted-foreground">
              {waiting === 1
                ? '1 sign-in was started but not finished.'
                : `${waiting} sign-ins were started but not finished.`}{' '}
              They do nothing, and you can ignore them.
            </p>
          ) : null}
        </div>
      </SheetContent>
    </Sheet>
  );
}
