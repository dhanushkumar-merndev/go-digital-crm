'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Mail } from 'lucide-react';
import { z } from 'zod';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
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
import { toast } from '@/components/ui/toast';
import { createClient } from '@/lib/supabase/client';

/**
 * Platform email price (product decision 2026-12-04). A dealership without its own Brevo
 * sends customer email from our account; each email is charged from Credits (1 Credit =
 * ₹1) at the Brevo cost plus a commission. The Super Admin sets the cost and default
 * commission here, and may give one dealership its own commission or a fixed price per
 * email. Dealerships that connect their own Brevo pay nothing.
 */

const amount = z.coerce.number();
const nullableAmount = amount.nullable();

const pricingSchema = z.object({
  cost_inr_per_email: amount,
  commission_percent: amount,
  organizations: z.array(
    z.object({
      organization_id: z.uuid(),
      organization_name: z.string(),
      commission_percent: nullableAmount,
      price_inr_per_email: nullableAmount,
      price_paise: z.coerce.number().int(),
    }),
  ),
});

const organizationPriceSchema = z.object({
  organization_id: z.uuid(),
  commission_percent: nullableAmount,
  price_inr_per_email: nullableAmount,
  price_paise: z.coerce.number().int(),
});

const pricingKey = ['platform-email-pricing'] as const;

async function fetchPricing() {
  const { data, error } = await createClient().rpc('get_platform_email_pricing');
  if (error) throw error;
  return pricingSchema.parse(data);
}

async function fetchOrganizationPrice(organizationId: string) {
  const { data, error } = await createClient().rpc('get_organization_email_price', {
    target_organization_id: organizationId,
  });
  if (error) throw error;
  return organizationPriceSchema.parse(data);
}

/** ₹ for one email, from paise. */
export function rupeesPerEmail(paise: number) {
  return `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;
}

function failureText(error: unknown) {
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (message.includes('PERMISSION')) return 'Verify Super Admin MFA, then try again.';
  if (message.includes('INVALID')) return 'Check the numbers: cost ₹0–100, commission 0–1000%.';
  return 'The price was not saved. Try again.';
}

export function PlatformEmailPriceCard() {
  const client = useQueryClient();
  const query = useQuery({ queryKey: pricingKey, queryFn: fetchPricing, staleTime: 60_000 });
  const [cost, setCost] = useState<string | null>(null);
  const [commission, setCommission] = useState<string | null>(null);
  const save = useMutation({
    meta: { toast: false },
    mutationFn: async () => {
      const { error } = await createClient().rpc('set_platform_email_pricing', {
        target_cost_inr_per_email: Number(cost ?? query.data?.cost_inr_per_email),
        target_commission_percent: Number(commission ?? query.data?.commission_percent),
      });
      if (error) throw error;
    },
    onSuccess: async () => {
      toast.add({ type: 'success', title: 'Platform email price saved' });
      setCost(null);
      setCommission(null);
      await client.invalidateQueries({ queryKey: pricingKey });
    },
    onError: (error) =>
      toast.add({ type: 'error', title: 'Price not saved', description: failureText(error) }),
  });
  const data = query.data;
  const costValue = cost ?? (data ? String(data.cost_inr_per_email) : '');
  const commissionValue = commission ?? (data ? String(data.commission_percent) : '');
  const preview =
    Number(costValue) >= 0 && Number(commissionValue) >= 0
      ? Math.max(1, Math.ceil(Number(costValue) * 100 * (1 + Number(commissionValue) / 100)))
      : null;

  return (
    <Card className="shadow-none">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Mail className="size-4" /> Platform email price
        </CardTitle>
        <CardDescription>
          Charged from Credits for each customer email a dealership sends from our Brevo account.
          Dealerships with their own Brevo connected pay nothing. Drip email always needs the
          dealership&apos;s own Brevo.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {query.isPending ? <Skeleton className="h-20 w-full" /> : null}
        {query.isError ? (
          <p className="text-sm text-muted-foreground">
            The email price is unavailable. Try again, or sign out and in again.
          </p>
        ) : null}
        {data ? (
          <form
            className="grid gap-4 sm:grid-cols-[1fr_1fr_auto] sm:items-end"
            onSubmit={(event) => {
              event.preventDefault();
              save.mutate();
            }}
          >
            <div className="space-y-1.5">
              <Label htmlFor="email-cost">Brevo cost, ₹ per email</Label>
              <Input
                id="email-cost"
                type="number"
                inputMode="decimal"
                min={0}
                max={100}
                step="0.0001"
                required
                value={costValue}
                onChange={(event) => setCost(event.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="email-commission">Default commission, %</Label>
              <Input
                id="email-commission"
                type="number"
                inputMode="decimal"
                min={0}
                max={1000}
                step="0.01"
                required
                value={commissionValue}
                onChange={(event) => setCommission(event.target.value)}
              />
            </div>
            <Button disabled={save.isPending || (cost === null && commission === null)}>
              {save.isPending ? 'Saving…' : 'Save'}
            </Button>
            <p className="text-xs text-muted-foreground sm:col-span-3">
              {preview !== null
                ? `A dealership on the default pays ${rupeesPerEmail(preview)} per email.`
                : null}{' '}
              {data.organizations.length
                ? `${data.organizations.length} dealership${data.organizations.length === 1 ? ' has its' : 's have their'} own price: ${data.organizations
                    .slice(0, 5)
                    .map((row) => `${row.organization_name} ${rupeesPerEmail(row.price_paise)}`)
                    .join(', ')}${data.organizations.length > 5 ? ', …' : ''}.`
                : 'No dealership has its own price.'}
            </p>
          </form>
        ) : null}
      </CardContent>
    </Card>
  );
}

type Mode = 'DEFAULT' | 'COMMISSION' | 'FIXED';

export function OrganizationEmailPriceDialog({
  organization,
  onClose,
}: {
  organization: { id: string; name: string };
  onClose: () => void;
}) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ['organization-email-price', organization.id],
    queryFn: () => fetchOrganizationPrice(organization.id),
  });
  const saved = query.data;
  const savedMode: Mode =
    saved?.price_inr_per_email != null
      ? 'FIXED'
      : saved?.commission_percent != null
        ? 'COMMISSION'
        : 'DEFAULT';
  const [mode, setMode] = useState<Mode | null>(null);
  const [value, setValue] = useState<string | null>(null);
  const activeMode = mode ?? savedMode;
  const savedValue =
    savedMode === 'FIXED'
      ? String(saved?.price_inr_per_email ?? '')
      : savedMode === 'COMMISSION'
        ? String(saved?.commission_percent ?? '')
        : '';
  const activeValue = value ?? (activeMode === savedMode ? savedValue : '');

  const save = useMutation({
    meta: { toast: false },
    mutationFn: async () => {
      const number = activeValue.trim() === '' ? null : Number(activeValue);
      const { error } = await createClient().rpc('set_organization_email_price', {
        target_organization_id: organization.id,
        target_commission_percent: activeMode === 'COMMISSION' ? number : null,
        target_price_inr_per_email: activeMode === 'FIXED' ? number : null,
      });
      if (error) throw error;
    },
    onSuccess: async () => {
      toast.add({ type: 'success', title: `Email price saved for ${organization.name}` });
      await client.invalidateQueries({ queryKey: pricingKey });
      await client.invalidateQueries({ queryKey: ['organization-email-price', organization.id] });
      onClose();
    },
    onError: (error) =>
      toast.add({ type: 'error', title: 'Price not saved', description: failureText(error) }),
  });

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Email price · {organization.name}</DialogTitle>
          <DialogDescription>
            What this dealership pays in Credits for each email sent from our Brevo account. Nothing
            is charged while it sends from its own Brevo.
          </DialogDescription>
        </DialogHeader>
        {query.isPending ? <Skeleton className="h-24 w-full" /> : null}
        {saved ? (
          <form
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              save.mutate();
            }}
          >
            <p className="text-sm text-muted-foreground">
              Current price: {rupeesPerEmail(saved.price_paise)} per email.
            </p>
            <div className="space-y-1.5">
              <Label htmlFor="org-email-mode">Price</Label>
              <Select
                value={activeMode}
                onValueChange={(next) => {
                  setMode(next as Mode);
                  setValue(null);
                }}
              >
                <SelectTrigger id="org-email-mode">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="DEFAULT">Platform default</SelectItem>
                  <SelectItem value="COMMISSION">Own commission on the Brevo cost</SelectItem>
                  <SelectItem value="FIXED">Fixed price per email</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {activeMode !== 'DEFAULT' ? (
              <div className="space-y-1.5">
                <Label htmlFor="org-email-value">
                  {activeMode === 'FIXED' ? '₹ per email' : 'Commission, %'}
                </Label>
                <Input
                  id="org-email-value"
                  type="number"
                  inputMode="decimal"
                  min={0}
                  max={activeMode === 'FIXED' ? 100 : 1000}
                  step={activeMode === 'FIXED' ? '0.0001' : '0.01'}
                  required
                  value={activeValue}
                  onChange={(event) => setValue(event.target.value)}
                />
              </div>
            ) : null}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose}>
                Cancel
              </Button>
              <Button disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save'}</Button>
            </DialogFooter>
          </form>
        ) : null}
        {query.isError ? (
          <p className="text-sm text-muted-foreground">
            The price is unavailable. Try again, or sign out and in again.
          </p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
