'use client';

import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  KeyRound,
  Lock,
  MoreHorizontal,
  Search,
  ShieldCheck,
  UserPlus,
  UsersRound,
} from 'lucide-react';
import { usePathname, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { TablePagination } from '@/components/shared/table-pagination';
import { PlatformUserAccessSkeleton } from '@/components/skeletons';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { toast } from '@/components/ui/toast';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { PageSpec } from '@/lib/domain';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import {
  createPlatformAdmin,
  fetchPlatformAdmins,
  PLATFORM_ADMIN_CONFIRMATION,
  platformAdminAction,
  platformAdminErrorMessages,
  type PlatformAdminRow,
} from './platform-user-access-api';
import { DealershipUserDirectory } from './platform-user-access-workspace';
import { platformErrorText, ReasonDialog } from './reason-dialog';

const dateTime = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' });

type Pending = { row: PlatformAdminRow; action: 'disable' | 'enable' } | null;

function CreateAdminDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [error, setError] = useState<string | null>(null);
  return (
    <ReasonDialog
      key={open ? 'open' : 'closed'}
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title="Add a Super Admin"
      description="This account can see and manage every dealership on the platform. They get an invitation email, set a password and must enrol an authenticator app on first sign-in."
      confirmLabel="Send invitation"
      confirmPhrase={PLATFORM_ADMIN_CONFIRMATION}
      error={error}
      onConfirm={async (reason) => {
        if (fullName.trim().length < 2 || !email.includes('@')) {
          setError('Enter their name and work email.');
          return;
        }
        try {
          const result = await createPlatformAdmin({
            fullName,
            email,
            reason,
            confirm: PLATFORM_ADMIN_CONFIRMATION,
          });
          toast.add(
            result.invite_status === 'SENT'
              ? { type: 'success', title: 'Super Admin invited', description: email.trim() }
              : {
                  type: 'warning',
                  title: 'Account created, email not sent',
                  description: 'Use Send password reset once the email provider works.',
                },
          );
          await queryClient.invalidateQueries({ queryKey: ['platform-admins'] });
          onClose();
        } catch (failure) {
          setError(platformErrorText(failure, platformAdminErrorMessages));
        }
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="grid gap-1.5">
          <Label htmlFor="admin-name">Full name</Label>
          <Input
            id="admin-name"
            value={fullName}
            maxLength={120}
            onChange={(event) => setFullName(event.target.value)}
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="admin-email">Work email</Label>
          <Input
            id="admin-email"
            type="email"
            value={email}
            maxLength={254}
            onChange={(event) => setEmail(event.target.value)}
          />
        </div>
      </div>
    </ReasonDialog>
  );
}

function SuperAdminList() {
  const queryClient = useQueryClient();
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<'ALL' | 'ACTIVE' | 'INACTIVE'>('ALL');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<25 | 50 | 100>(25);
  const [creating, setCreating] = useState(false);
  const [pending, setPending] = useState<Pending>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const debouncedSearch = useDebouncedValue(search, 300);
  const query = useQuery({
    queryKey: ['platform-admins', debouncedSearch, status, page, pageSize],
    queryFn: ({ signal }) =>
      fetchPlatformAdmins({ search: debouncedSearch, status, page, pageSize }, signal),
    placeholderData: keepPreviousData,
  });

  async function sendReset(row: PlatformAdminRow) {
    try {
      await platformAdminAction({ action: 'password_reset', userId: row.id });
      toast.add({ type: 'success', title: 'Password reset sent', description: row.email });
    } catch (failure) {
      toast.add({
        type: 'error',
        title: 'Reset not sent',
        description: platformErrorText(failure, platformAdminErrorMessages),
      });
    }
  }

  if (query.isPending) return <PlatformUserAccessSkeleton />;
  if (query.isError || !query.data)
    return (
      <ErrorState
        title="Super Admins could not be loaded"
        description="This view requires an MFA-assured Super Admin session."
        onRetry={() => void query.refetch()}
      />
    );
  const data = query.data;
  const enrolledShare = data.kpis.total
    ? Math.round((data.kpis.mfa_enrolled / data.kpis.total) * 100)
    : 0;

  return (
    <>
      <KpiGrid
        className="xl:grid-cols-4"
        metrics={[
          { label: 'Super Admins', value: String(data.kpis.total), icon: UsersRound },
          {
            label: 'Active',
            value: String(data.kpis.active),
            icon: ShieldCheck,
            tone: 'success',
          },
          {
            label: 'Authenticator enrolled',
            value: `${enrolledShare}%`,
            helper: `${data.kpis.mfa_enrolled} of ${data.kpis.total}`,
            icon: KeyRound,
            tone: enrolledShare < 100 ? 'warning' : 'success',
          },
          {
            label: 'Sign-ins locked now',
            value: String(data.kpis.locked),
            helper: 'Across all accounts',
            icon: Lock,
            tone: data.kpis.locked ? 'warning' : 'default',
          },
        ]}
      />
      {data.kpis.active === 1 ? (
        <Alert className="border-amber-200 bg-amber-50 text-amber-900">
          <AlertDescription>
            There is one active Super Admin. Add a second so the platform is never locked out.
          </AlertDescription>
        </Alert>
      ) : null}
      <Card className="overflow-hidden shadow-none">
        <CardHeader className="border-b p-4">
          <div className="flex flex-col gap-3 md:flex-row md:items-center">
            <div className="relative flex-1 md:max-w-sm">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="pl-9"
                value={search}
                placeholder="Search name or email"
                aria-label="Search Super Admins"
                onChange={(event) => {
                  setSearch(event.target.value);
                  setPage(1);
                }}
              />
            </div>
            <Select
              value={status}
              onValueChange={(value) => {
                setStatus(value as typeof status);
                setPage(1);
              }}
            >
              <SelectTrigger className="md:w-40" aria-label="Status">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="ALL">All</SelectItem>
                <SelectItem value="ACTIVE">Active</SelectItem>
                <SelectItem value="INACTIVE">Disabled</SelectItem>
              </SelectContent>
            </Select>
            <Button className="md:ml-auto" onClick={() => setCreating(true)}>
              <UserPlus className="size-4" /> Add Super Admin
            </Button>
          </div>
        </CardHeader>
        <CardContent
          className={query.isFetching ? 'overflow-x-auto p-0 opacity-65' : 'overflow-x-auto p-0'}
        >
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>User</TableHead>
                <TableHead>Authenticator</TableHead>
                <TableHead>Last sign-in</TableHead>
                <TableHead>Added by</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.rows.map((row) => {
                const self = row.id === data.viewer_id;
                return (
                  <TableRow key={row.id}>
                    <TableCell>
                      <p className="font-medium">
                        {row.full_name}
                        {self ? (
                          <span className="ml-2 text-xs text-muted-foreground">(you)</span>
                        ) : null}
                      </p>
                      <p className="text-xs text-muted-foreground">{row.email}</p>
                    </TableCell>
                    <TableCell>
                      <Badge variant={row.mfa_enrolled ? 'success' : 'warning'}>
                        {row.mfa_enrolled ? 'Enrolled' : 'Not enrolled'}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground">
                      {row.last_sign_in_at
                        ? dateTime.format(new Date(row.last_sign_in_at))
                        : 'Never'}
                    </TableCell>
                    <TableCell className="text-sm">{row.created_by ?? '—'}</TableCell>
                    <TableCell>
                      <Badge variant={row.active ? 'success' : 'secondary'}>
                        {row.active ? 'Active' : 'Disabled'}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-right">
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            size="icon"
                            variant="ghost"
                            aria-label={`Actions for ${row.full_name}`}
                          >
                            <MoreHorizontal className="size-4" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem
                            disabled={!row.active}
                            onSelect={() => void sendReset(row)}
                          >
                            Send password reset
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          {row.active ? (
                            <DropdownMenuItem
                              disabled={self}
                              className="text-destructive focus:text-destructive"
                              onSelect={() => {
                                setActionError(null);
                                setPending({ row, action: 'disable' });
                              }}
                            >
                              Disable…
                            </DropdownMenuItem>
                          ) : (
                            <DropdownMenuItem
                              onSelect={() => {
                                setActionError(null);
                                setPending({ row, action: 'enable' });
                              }}
                            >
                              Enable…
                            </DropdownMenuItem>
                          )}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </TableCell>
                  </TableRow>
                );
              })}
              {!data.rows.length ? (
                <TableRow>
                  <TableCell
                    colSpan={6}
                    className="py-10 text-center text-sm text-muted-foreground"
                  >
                    No Super Admins match these filters.
                  </TableCell>
                </TableRow>
              ) : null}
            </TableBody>
          </Table>
          <TablePagination
            page={page}
            pageSize={pageSize}
            total={data.total}
            onPageChange={setPage}
            onPageSizeChange={(size) => {
              setPageSize(size);
              setPage(1);
            }}
          />
        </CardContent>
      </Card>
      <CreateAdminDialog open={creating} onClose={() => setCreating(false)} />
      <ReasonDialog
        key={pending ? `${pending.row.id}:${pending.action}` : 'none'}
        open={pending !== null}
        onOpenChange={(open) => !open && setPending(null)}
        title={pending?.action === 'disable' ? 'Disable Super Admin' : 'Enable Super Admin'}
        description={
          pending?.action === 'disable'
            ? `${pending.row.full_name} is signed out everywhere and cannot sign in until enabled again.`
            : `${pending?.row.full_name ?? ''} can sign in again.`
        }
        confirmLabel={pending?.action === 'disable' ? 'Disable' : 'Enable'}
        destructive={pending?.action === 'disable'}
        error={actionError}
        onConfirm={async (reason) => {
          if (!pending) return;
          try {
            await platformAdminAction({ action: pending.action, userId: pending.row.id, reason });
            toast.add({
              type: 'success',
              title: pending.action === 'disable' ? 'Super Admin disabled' : 'Super Admin enabled',
            });
            setPending(null);
            await queryClient.invalidateQueries({ queryKey: ['platform-admins'] });
          } catch (failure) {
            setActionError(platformErrorText(failure, platformAdminErrorMessages));
          }
        }}
      />
    </>
  );
}

/** Users & Access: platform administrators, plus a read-only directory of dealership users. */
export function PlatformAdminWorkspace({ spec }: { spec: PageSpec }) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [view, setView] = useState<'admins' | 'dealership-users'>(
    searchParams.get('view') === 'dealership-users' ? 'dealership-users' : 'admins',
  );
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="Who can run the platform. Dealership staff are managed by each dealership's Client Admin; their list here is read-only."
      />
      <UnderlineTabs
        ariaLabel="Platform user views"
        value={view}
        onValueChange={(value) => {
          setView(value as typeof view);
          replaceQueryString(pathname, value === 'admins' ? '' : `view=${value}`);
        }}
        tabs={[
          { value: 'admins', label: 'Super Admins' },
          { value: 'dealership-users', label: 'Dealership users (read-only)' },
        ]}
      />
      {view === 'admins' ? <SuperAdminList /> : <DealershipUserDirectory />}
    </PageShell>
  );
}
