'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Coins, Pencil, Plus, WalletCards } from 'lucide-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import type { PageSpec } from '@/lib/domain';
import { inr, useVoice } from './use-voice';
import { voiceErrorMessage, voiceSend } from './voice-api';
import {
  CallingPriceFields,
  callingPriceFrom,
  callingPriceValid,
  saveCallingPrice,
  type CallingPrice,
} from './calling-price';
import { PlatformCallCosts } from './platform-call-costs';
import { ProvidersWorkspace } from './voice-providers';
import type { AdminNumbers, BillingOverview, OrgFeatures, OrgSummary } from './voice-types';

/**
 * Calling for the Super Admin: which dealerships have calling and what it may do, the
 * number pool and who each number belongs to, credits, and this month's margin. Every
 * active dealership is listed, registered with the voice server on first view.
 */
const views = ['dealerships', 'numbers', 'billing', 'calls', 'providers'] as const;
type View = (typeof views)[number];

function useWrite(paths: string[]) {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { toast: false },
    mutationFn: (input: {
      method: 'POST' | 'PUT' | 'DELETE';
      path: string;
      body?: unknown;
      done: string;
    }) => voiceSend(input.method, input.path, input.body),
    onSuccess: (_, input) => {
      toast.add({ type: 'success', title: input.done });
      for (const path of paths) void queryClient.invalidateQueries({ queryKey: ['voice', path] });
    },
    onError: (error) =>
      toast.add({ type: 'error', title: 'Not saved', description: voiceErrorMessage(error) }),
  });
}

/** A CRM dealership: linked tenants use the CRM organisation ID as their slug. The voice
 * server's own built-in organisation is not a dealership and is left out. */
const isDealership = (org: { id: string; slug: string }) => org.slug === org.id;

const featureLabel: Record<keyof OrgFeatures, string> = {
  staff_calling: 'Staff calling',
  ivr: 'IVR',
  ai: 'AI agents',
  api: 'API',
};

/** The extra a dealership pays per minute on top of the real cost (blank = none). */
function PricingDialog({ org, onClose }: { org: OrgSummary; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [price, setPrice] = useState<CallingPrice>(() =>
    callingPriceFrom(org.billing.custom_rates),
  );
  const save = useMutation({
    meta: { toast: false },
    mutationFn: () => saveCallingPrice(org.id, price),
    onSuccess: () => {
      toast.add({ type: 'success', title: 'Calling price saved' });
      for (const path of ['admin/orgs', 'admin/billing/overview'])
        void queryClient.invalidateQueries({ queryKey: ['voice', path] });
      onClose();
    },
    onError: () =>
      toast.add({
        type: 'error',
        title: 'Not saved',
        description: 'Check the amounts and try again.',
      }),
  });
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>Calling price · {org.name}</DialogTitle>
          <DialogDescription>
            Applies to calls that start after saving. Earlier calls keep the price they were
            charged.
          </DialogDescription>
        </DialogHeader>
        <CallingPriceFields
          value={price}
          onChange={setPrice}
          defaults={org.billing.rates}
          idPrefix={`price-${org.id}`}
        />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={save.isPending || !callingPriceValid(price)}
            onClick={() => save.mutate()}
          >
            Save price
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Dealerships() {
  const orgs = useVoice<{ orgs: OrgSummary[] }>('admin/orgs');
  const write = useWrite(['admin/orgs', 'admin/billing/overview']);
  const dealerships = (orgs.data?.orgs ?? []).filter(isDealership);
  const [editing, setEditing] = useState<OrgSummary | null>(null);
  const [features, setFeatures] = useState<OrgFeatures | null>(null);
  const [maxCalls, setMaxCalls] = useState('10');
  const [active, setActive] = useState(true);
  const [crediting, setCrediting] = useState<OrgSummary | null>(null);
  const [pricing, setPricing] = useState<OrgSummary | null>(null);
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  if (orgs.isPending) return <Skeleton className="h-64" />;
  if (orgs.isError)
    return <ErrorState reference="GDM-VOICE-ORGS" onRetry={() => void orgs.refetch()} />;
  return (
    <SectionCard title="Dealerships" description="Calling for each active dealership." flush>
      {dealerships.length ? (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Dealership</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Features</TableHead>
              <TableHead className="text-right">Calls (30 days)</TableHead>
              <TableHead className="text-right">Balance</TableHead>
              <TableHead className="w-32" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {dealerships.map((org) => (
              <TableRow key={org.id}>
                <TableCell>
                  <div className="font-medium">{org.name}</div>
                  <div className="text-xs text-muted-foreground">
                    {org.users} linked people · up to {org.max_concurrent_calls} calls at once
                  </div>
                </TableCell>
                <TableCell>
                  <Badge variant={org.status === 'active' ? 'success' : 'destructive'}>
                    {org.status === 'active' ? 'Active' : 'Suspended'}
                  </Badge>
                </TableCell>
                <TableCell className="space-x-1">
                  {(Object.keys(featureLabel) as Array<keyof OrgFeatures>)
                    .filter((key) => org.features[key])
                    .map((key) => (
                      <Badge key={key} variant="outline">
                        {featureLabel[key]}
                      </Badge>
                    ))}
                </TableCell>
                <TableCell className="text-right tabular-nums">{org.calls_30d}</TableCell>
                <TableCell className="text-right tabular-nums">
                  {inr(org.billing.balance)}
                  {org.billing.low ? (
                    <div className="text-xs text-amber-700">Low balance</div>
                  ) : null}
                </TableCell>
                <TableCell className="text-right whitespace-nowrap">
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={`Calling price for ${org.name}`}
                    onClick={() => setPricing(org)}
                  >
                    <Coins className="size-3.5" />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={`Add credit for ${org.name}`}
                    onClick={() => {
                      setCrediting(org);
                      setAmount('');
                      setNote('');
                    }}
                  >
                    <WalletCards className="size-3.5" />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={`Edit ${org.name}`}
                    onClick={() => {
                      setEditing(org);
                      setFeatures(org.features);
                      setMaxCalls(String(org.max_concurrent_calls));
                      setActive(org.status === 'active');
                    }}
                  >
                    <Pencil className="size-3.5" />
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : (
        <EmptyState bare title="No active dealerships" />
      )}

      <Dialog open={Boolean(editing)} onOpenChange={(open) => !open && setEditing(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editing?.name}</DialogTitle>
            <DialogDescription>What calling this dealership may use.</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {features
              ? (Object.keys(featureLabel) as Array<keyof OrgFeatures>).map((key) => (
                  <div
                    key={key}
                    className="flex items-center justify-between rounded-md border p-3"
                  >
                    <Label htmlFor={`voice-feature-${key}`}>{featureLabel[key]}</Label>
                    <Switch
                      id={`voice-feature-${key}`}
                      checked={features[key]}
                      onCheckedChange={(value: boolean) =>
                        setFeatures({ ...features, [key]: value })
                      }
                    />
                  </div>
                ))
              : null}
            <div className="space-y-2">
              <Label htmlFor="voice-max-calls">Calls at once</Label>
              <Input
                id="voice-max-calls"
                type="number"
                min={0}
                max={500}
                value={maxCalls}
                onChange={(event) => setMaxCalls(event.target.value)}
              />
            </div>
            <div className="flex items-center justify-between rounded-md border p-3">
              <Label htmlFor="voice-org-active">Calling active</Label>
              <Switch
                id="voice-org-active"
                checked={active}
                onCheckedChange={(value: boolean) => setActive(value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditing(null)}>
              Cancel
            </Button>
            <Button
              disabled={write.isPending}
              onClick={() =>
                editing &&
                write.mutate(
                  {
                    method: 'PUT',
                    path: `admin/orgs/${editing.id}`,
                    body: {
                      name: editing.name,
                      features,
                      max_concurrent_calls: Number(maxCalls) || 0,
                      status: active ? 'active' : 'suspended',
                    },
                    done: 'Calling settings saved',
                  },
                  { onSuccess: () => setEditing(null) },
                )
              }
            >
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {pricing ? (
        <PricingDialog key={pricing.id} org={pricing} onClose={() => setPricing(null)} />
      ) : null}

      <Dialog open={Boolean(crediting)} onOpenChange={(open) => !open && setCrediting(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add calling credit</DialogTitle>
            <DialogDescription>
              {crediting?.name} · balance {inr(crediting?.billing.balance)}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-2">
              <Label htmlFor="voice-credit-amount">Amount (₹)</Label>
              <Input
                id="voice-credit-amount"
                type="number"
                min={1}
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="voice-credit-note">Reason</Label>
              <Textarea
                id="voice-credit-note"
                value={note}
                maxLength={200}
                onChange={(event) => setNote(event.target.value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCrediting(null)}>
              Cancel
            </Button>
            <Button
              disabled={write.isPending || !(Number(amount) > 0) || !note.trim()}
              onClick={() =>
                crediting &&
                write.mutate(
                  {
                    method: 'POST',
                    path: `admin/orgs/${crediting.id}/credits`,
                    body: { kind: 'topup', amount_inr: Number(amount), note: note.trim() },
                    done: 'Credit added',
                  },
                  { onSuccess: () => setCrediting(null) },
                )
              }
            >
              Add credit
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SectionCard>
  );
}

function Numbers() {
  const numbers = useVoice<AdminNumbers>('admin/numbers');
  const orgs = useVoice<{ orgs: OrgSummary[] }>('admin/orgs');
  const write = useWrite(['admin/numbers']);
  const [adding, setAdding] = useState(false);
  const [number, setNumber] = useState('+91');
  const [label, setLabel] = useState('');
  const [org, setOrg] = useState('none');
  if (numbers.isPending) return <Skeleton className="h-64" />;
  if (numbers.isError)
    return <ErrorState reference="GDM-VOICE-POOL" onRetry={() => void numbers.refetch()} />;
  const orgList = (orgs.data?.orgs ?? []).filter(isDealership);
  return (
    <SectionCard
      title="Number pool"
      description={
        numbers.data.plivo_configured
          ? 'Numbers and the dealership each one is rented to.'
          : 'Plivo is not configured on the voice server yet; numbers cannot take calls.'
      }
      action={
        <Button size="sm" onClick={() => setAdding(true)}>
          <Plus className="size-3.5" /> Add number
        </Button>
      }
      flush
    >
      {numbers.data.numbers.length ? (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Number</TableHead>
              <TableHead>Label</TableHead>
              <TableHead>Dealership</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {numbers.data.numbers.map((item) => (
              <TableRow key={item.id}>
                <TableCell className="font-medium tabular-nums">{item.number}</TableCell>
                <TableCell>{item.label || '—'}</TableCell>
                <TableCell className="w-72">
                  <Select
                    value={item.org_id ?? 'none'}
                    onValueChange={(value) =>
                      write.mutate({
                        method: 'PUT',
                        path: `admin/numbers/${item.id}`,
                        body: { org_id: value === 'none' ? null : value },
                        done: 'Number moved',
                      })
                    }
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">Not rented</SelectItem>
                      {orgList.map((option) => (
                        <SelectItem key={option.id} value={option.id}>
                          {option.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : (
        <EmptyState bare title="No numbers in the pool" />
      )}

      <Dialog open={adding} onOpenChange={setAdding}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add a number</DialogTitle>
            <DialogDescription>A Plivo number in E.164 form.</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-2">
              <Label htmlFor="voice-pool-number">Number</Label>
              <Input
                id="voice-pool-number"
                value={number}
                inputMode="tel"
                onChange={(event) => setNumber(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="voice-pool-label">Label</Label>
              <Input
                id="voice-pool-label"
                value={label}
                maxLength={100}
                onChange={(event) => setLabel(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label>Rent to</Label>
              <Select value={org} onValueChange={setOrg}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">Not rented yet</SelectItem>
                  {orgList.map((option) => (
                    <SelectItem key={option.id} value={option.id}>
                      {option.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAdding(false)}>
              Cancel
            </Button>
            <Button
              disabled={write.isPending || !/^\+\d{8,15}$/.test(number.replace(/\s/g, ''))}
              onClick={() =>
                write.mutate(
                  {
                    method: 'POST',
                    path: 'admin/numbers',
                    body: {
                      number: number.replace(/\s/g, ''),
                      label: label.trim(),
                      org_id: org === 'none' ? null : org,
                    },
                    done: 'Number added',
                  },
                  {
                    onSuccess: () => {
                      setAdding(false);
                      setNumber('+91');
                      setLabel('');
                      setOrg('none');
                    },
                  },
                )
              }
            >
              Add
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SectionCard>
  );
}

function Billing() {
  const overview = useVoice<BillingOverview>('admin/billing/overview', 60_000);
  if (overview.isPending) return <Skeleton className="h-64" />;
  if (overview.isError)
    return <ErrorState reference="GDM-VOICE-MARGIN" onRetry={() => void overview.refetch()} />;
  const { totals, orgs } = overview.data;
  const charged = orgs.filter((org) => org.charged > 0);
  return (
    <div className="space-y-5">
      <KpiGrid
        metrics={[
          { label: 'Charged this month', value: inr(totals.charged) },
          { label: 'Charged before GST', value: inr(totals.charged_excl_gst) },
          { label: 'Provider cost', value: inr(totals.real_cost_excl_gst) },
          { label: 'Margin', value: inr(totals.margin_excl_gst) },
        ]}
      />
      <SectionCard title="Charged by dealership" description={overview.data.month}>
        {charged.length ? (
          <EChart
            kind="bar"
            data={charged.map((org) => ({
              name: org.name,
              value: org.charged_excl_gst,
              secondary: org.real_cost_excl_gst,
            }))}
            seriesNames={['Charged', 'Provider cost']}
            className="h-[280px]"
          />
        ) : (
          <EmptyState bare title="No charged calls this month" />
        )}
      </SectionCard>
    </div>
  );
}

const viewLabel: Record<View, string> = {
  dealerships: 'Dealerships',
  numbers: 'Numbers',
  billing: 'Billing',
  calls: 'Call costs',
  providers: 'Providers',
};

export function PlatformCallingWorkspace({ spec }: { spec: PageSpec }) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const requested = searchParams.get('view');
  const view: View = views.includes(requested as View) ? (requested as View) : 'dealerships';
  function select(next: string) {
    const params = new URLSearchParams(searchParams.toString());
    if (next === 'dealerships') params.delete('view');
    else params.set('view', next);
    const query = params.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
  }
  return (
    <PageShell>
      <PageHeader
        spec={spec}
        description="Which dealerships have calling, the number pool, credits, this month's margin, what each call cost and the provider keys and prices."
      />
      <Tabs value={view} onValueChange={select}>
        <TabsList>
          {views.map((value) => (
            <TabsTrigger key={value} value={value}>
              {viewLabel[value]}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="dealerships" className="mt-4">
          {view === 'dealerships' ? <Dealerships /> : null}
        </TabsContent>
        <TabsContent value="numbers" className="mt-4">
          {view === 'numbers' ? <Numbers /> : null}
        </TabsContent>
        <TabsContent value="billing" className="mt-4">
          {view === 'billing' ? <Billing /> : null}
        </TabsContent>
        <TabsContent value="calls" className="mt-4">
          {view === 'calls' ? <PlatformCallCosts /> : null}
        </TabsContent>
        <TabsContent value="providers" className="mt-4">
          {view === 'providers' ? <ProvidersWorkspace /> : null}
        </TabsContent>
      </Tabs>
    </PageShell>
  );
}
