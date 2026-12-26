'use client';

import { TablePagination } from '@/components/shared/table-pagination';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
  BrainCircuit,
  CalendarClock,
  Coins,
  Mail,
  Plus,
  ScrollText,
  Search,
} from 'lucide-react';
import Link from 'next/link';
import { EChart } from '@/components/charts/e-chart';
import { EmptyState } from '@/components/shared/page-states';
import { Progress } from '@/components/ui/progress';
import { cn } from '@/lib/utils';
import { StatusBadge } from '@/components/shared/status-badge';
import { PlatformAiUsageSkeleton } from '@/components/skeletons';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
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
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { PageSpec } from '@/lib/domain';
import { fetchPlatformAiUsage, type PlatformAiUsage } from './platform-ai-usage-workspace-api';
import { CreditGrantDialog, CreditLedgerTable } from './credit-components';
import { OrganizationEmailPriceDialog, PlatformEmailPriceCard } from './platform-email-price';

type Organization = PlatformAiUsage['organizations'][number];

function CreditLedgerSheet({
  organization,
  onClose,
}: {
  organization: Organization;
  onClose: () => void;
}) {
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" className="w-full max-w-4xl overflow-y-auto sm:w-[860px]">
        <SheetHeader>
          <SheetTitle>{organization.name} · Credit ledger</SheetTitle>
          <SheetDescription>
            Append-only history. Current balance {organization.balance.toLocaleString('en-IN')}{' '}
            Credits.{' '}
            <Link
              className="text-blue-700 hover:underline"
              href={`/super-admin/credits-usage/${organization.id}`}
            >
              Open the dealership&apos;s Credits page
            </Link>
          </SheetDescription>
        </SheetHeader>
        <div className="px-4 pb-5">
          <div className="rounded-lg border">
            <CreditLedgerTable organizationId={organization.id} />
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}

export function PlatformAiUsageWorkspace({ spec }: { spec: PageSpec }) {
  const [days, setDays] = useState<7 | 14 | 30>(7);
  const [page, setPage] = useState(1);
  const [searchInput, setSearchInput] = useState('');
  const [allocationOrganization, setAllocationOrganization] = useState<Organization | null>(null);
  const [ledgerOrganization, setLedgerOrganization] = useState<Organization | null>(null);
  const [emailPriceOrganization, setEmailPriceOrganization] = useState<Organization | null>(null);
  const search = useDebouncedValue(searchInput, 300);
  const query = useQuery({
    queryKey: ['platform-ai-usage-workspace', days, page, search],
    queryFn: ({ signal }) => fetchPlatformAiUsage({ days, page, search, signal }),
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });
  const data = query.data;
  const maxBalance = data
    ? Math.max(1, ...data.organizations.map((organization) => organization.balance))
    : 1;

  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="One Credits wallet per dealership (1 Credit = ₹1) for AI, platform email and live-tracking boost. Credits can be added to active, maintenance or suspended dealerships. Calling has its own wallet."
        actions={
          <>
            <Select
              value={String(days)}
              onValueChange={(value) => {
                setDays(Number(value) as 7 | 14 | 30);
                setPage(1);
              }}
            >
              <SelectTrigger className="w-40">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="7">Last 7 days</SelectItem>
                <SelectItem value="14">Last 14 days</SelectItem>
                <SelectItem value="30">Last 30 days</SelectItem>
              </SelectContent>
            </Select>
          </>
        }
      />
      {query.isPending ? <PlatformAiUsageSkeleton /> : null}
      {data ? <PlatformWalletCard data={data} /> : null}
      {data ? (
        <div className="grid gap-5 xl:grid-cols-[minmax(0,1.35fr)_minmax(320px,0.65fr)]">
          <Card className="shadow-none">
            <CardHeader>
              <CardTitle className="text-base">Credit usage over time</CardTitle>
              <CardDescription>Consumption recorded by day</CardDescription>
            </CardHeader>
            <CardContent>
              <EChart
                kind="line"
                data={data.daily.map((day) => ({ name: day.name, value: 0 }))}
                series={[{ name: 'Credits used', values: data.daily.map((day) => day.value) }]}
                colors={['#2563eb']}
                className="h-[300px]"
              />
            </CardContent>
          </Card>
          <Card className="shadow-none">
            <CardHeader>
              <CardTitle className="text-base">Usage by feature</CardTitle>
              <CardDescription>What the Credits were spent on in this period</CardDescription>
            </CardHeader>
            <CardContent>
              {data.features.length ? (
                <EChart
                  kind="donut"
                  data={data.features.map((feature) => ({
                    name: featureLabel(feature.name),
                    value: feature.value,
                  }))}
                  className="h-[300px]"
                />
              ) : (
                <EmptyState
                  bare
                  title="Nothing used in this period"
                  description="No dealership spent Credits on AI, email or tracking."
                  className="h-[300px]"
                />
              )}
            </CardContent>
          </Card>
          <Card className="shadow-none min-w-0 xl:col-span-2">
            <CardHeader>
              <CardTitle className="text-base">Top dealerships by usage · {data.days}d</CardTitle>
              <CardDescription>The ten that used the most Credits in this period</CardDescription>
            </CardHeader>
            <CardContent>
              {data.top_tenants.length ? (
                <EChart
                  kind="bar"
                  data={data.top_tenants.map((tenant) => ({
                    name: tenant.name,
                    value: tenant.value,
                  }))}
                  className="h-[280px]"
                />
              ) : (
                <p className="py-10 text-center text-sm text-muted-foreground">
                  No Credits were used in this period.
                </p>
              )}
            </CardContent>
          </Card>
        </div>
      ) : null}
      <PlatformEmailPriceCard />
      <Card className="shadow-none">
        <CardContent className="p-4">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={searchInput}
              onChange={(event) => {
                setSearchInput(event.target.value);
                setPage(1);
              }}
              className="pl-9"
              placeholder="Search dealership"
              aria-label="Search dealership credit usage"
            />
          </div>
        </CardContent>
      </Card>
      {query.isError ? (
        <Card className="shadow-none">
          <CardContent className="p-10 text-center text-sm text-muted-foreground">
            Credit usage is unavailable. Confirm Super Admin MFA access.
          </CardContent>
        </Card>
      ) : null}
      {data ? (
        <Card className="overflow-hidden shadow-none">
          <CardHeader>
            <CardTitle className="text-base">Credits by dealership</CardTitle>
            <CardDescription>25 dealerships per server page</CardDescription>
          </CardHeader>
          <CardContent className="overflow-x-auto p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Dealership</TableHead>
                  <TableHead>Credits used · {data.days}d</TableHead>
                  <TableHead>Daily average</TableHead>
                  <TableHead>Credit balance</TableHead>
                  <TableHead>Dealership status</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.organizations.map((organization) => (
                  <TableRow key={organization.id}>
                    <TableCell>
                      <Link
                        className="font-medium text-blue-700 hover:underline"
                        href={`/super-admin/credits-usage/${organization.id}`}
                      >
                        {organization.name}
                      </Link>
                    </TableCell>
                    <TableCell>{organization.used_period.toLocaleString('en-IN')}</TableCell>
                    <TableCell>{organization.daily_average.toLocaleString('en-IN')}</TableCell>
                    <TableCell className="min-w-44">
                      <div className="flex items-center gap-2">
                        <div className="min-w-0 flex-1">
                          <Progress
                            value={Math.max(2, (organization.balance / maxBalance) * 100)}
                            indicatorClassName={
                              organization.balance <= 0
                                ? 'bg-rose-500'
                                : organization.balance < data.kpis.low_threshold
                                  ? 'bg-amber-500'
                                  : 'bg-emerald-500'
                            }
                          />
                        </div>
                        <span
                          className={cn(
                            'w-16 text-right tabular-nums',
                            organization.balance < data.kpis.low_threshold &&
                              'font-medium text-amber-700',
                            organization.balance <= 0 && 'text-rose-700',
                          )}
                        >
                          {organization.balance.toLocaleString('en-IN')}
                        </span>
                      </div>
                    </TableCell>
                    <TableCell>
                      <StatusBadge value={organization.status} />
                    </TableCell>
                    <TableCell>
                      <div className="flex justify-end gap-2">
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => setLedgerOrganization(organization)}
                        >
                          <ScrollText className="size-4" /> Ledger
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          title="Email price for this dealership"
                          onClick={() => setEmailPriceOrganization(organization)}
                        >
                          <Mail className="size-4" /> Email price
                        </Button>
                        <Button
                          size="sm"
                          disabled={!organization.credit_allocation_allowed}
                          title={
                            organization.credit_allocation_allowed
                              ? 'Add Credits'
                              : 'Available after dealership activation'
                          }
                          onClick={() => setAllocationOrganization(organization)}
                        >
                          <Plus className="size-4" /> Add / adjust
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
                {!data.organizations.length ? (
                  <TableRow>
                    <TableCell
                      colSpan={6}
                      className="py-10 text-center text-sm text-muted-foreground"
                    >
                      No dealerships match this server-side search.
                    </TableCell>
                  </TableRow>
                ) : null}
              </TableBody>
            </Table>
          </CardContent>
          <TablePagination page={page} pageSize={25} total={data.total} onPageChange={setPage} />
        </Card>
      ) : null}
      {allocationOrganization ? (
        <CreditGrantDialog
          organization={allocationOrganization}
          onClose={() => setAllocationOrganization(null)}
        />
      ) : null}
      {emailPriceOrganization ? (
        <OrganizationEmailPriceDialog
          organization={emailPriceOrganization}
          onClose={() => setEmailPriceOrganization(null)}
        />
      ) : null}
      {ledgerOrganization ? (
        <CreditLedgerSheet
          organization={ledgerOrganization}
          onClose={() => setLedgerOrganization(null)}
        />
      ) : null}
    </PageShell>
  );
}

/** `call_transcription` -> "Call transcription"; the ledger stores keys, people read words. */
function featureLabel(key: string) {
  const known: Record<string, string> = {
    PLATFORM_EMAIL: 'Platform email',
    TRACKING_BOOST: 'Live tracking boost',
  };
  if (known[key]) return known[key];
  const words = key
    .replace(/^ai_/i, '')
    .replace(/[_.-]+/g, ' ')
    .trim()
    .toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : 'Other';
}

/** The whole platform's Credits in one card: how much is left of what was given out. */
function PlatformWalletCard({ data }: { data: PlatformAiUsage }) {
  const { kpis } = data;
  const left = Math.max(0, kpis.remaining);
  const share = kpis.allocated ? Math.round((left / kpis.allocated) * 100) : 0;
  const tone = share >= 40 ? 'bg-emerald-500' : share >= 15 ? 'bg-amber-500' : 'bg-rose-500';
  return (
    <Card className="shadow-none">
      <CardContent className="grid gap-5 p-5 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
        <div>
          <p className="flex items-center gap-1.5 text-sm text-muted-foreground">
            <Coins className="size-4" /> Credits left across all dealerships
          </p>
          <p className="mt-1 text-3xl font-semibold tabular-nums">
            {left.toLocaleString('en-IN')}
            <span className="ml-2 text-sm font-normal text-muted-foreground">
              of {kpis.allocated.toLocaleString('en-IN')} given out
            </span>
          </p>
          <div className="mt-3">
            <Progress value={share} indicatorClassName={tone} className="h-3" />
          </div>
          <p className="mt-1.5 text-xs text-muted-foreground">
            {share}% left · 1 Credit = ₹1 · calling has its own wallet
          </p>
        </div>
        <div className="grid grid-cols-3 gap-2">
          {[
            {
              label: `Used · ${data.days} days`,
              value: kpis.used_period,
              icon: BrainCircuit,
              className: 'bg-blue-50 text-blue-700',
            },
            {
              label: `Today · avg ${kpis.average_daily_usage.toLocaleString('en-IN')}`,
              value: kpis.used_today,
              icon: CalendarClock,
              className: 'bg-violet-50 text-violet-700',
            },
            {
              label: `Low (< ${kpis.low_threshold.toLocaleString('en-IN')})`,
              value: kpis.low_balance_tenants,
              icon: AlertTriangle,
              className: kpis.low_balance_tenants
                ? 'bg-amber-50 text-amber-700'
                : 'bg-emerald-50 text-emerald-700',
            },
          ].map((tile) => (
            <div key={tile.label} className="rounded-lg border p-3">
              <span className={cn('grid size-8 place-items-center rounded-lg', tile.className)}>
                <tile.icon className="size-4" />
              </span>
              <p className="mt-2 text-xl font-semibold tabular-nums">
                {tile.value.toLocaleString('en-IN')}
              </p>
              <p className="truncate text-xs text-muted-foreground">{tile.label}</p>
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
