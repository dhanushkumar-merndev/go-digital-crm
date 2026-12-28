'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import { platformErrorText } from '@/features/platform/reason-dialog';
import { ManagerApprovalsWorkspace } from '@/features/sales/manager-approvals-workspace';
import type { PageSpec } from '@/lib/domain';
import { formatCurrency } from '@/lib/format';
import { fetchOwnerLimits, saveOwnerLimits, type OwnerLimits } from './owner-desk-api';

/** What reaches the owner, and what is waiting for a decision. */
export function OwnerApprovalsPage({ spec }: { spec: PageSpec }) {
  return <ManagerApprovalsWorkspace spec={spec} intro={<LimitsCard />} />;
}

function LimitsCard() {
  const scope = workspaceQueryScope(useWorkspaceSession());
  const limits = useQuery({
    queryKey: ['owner-limits', ...scope],
    queryFn: ({ signal }) => fetchOwnerLimits(signal),
    staleTime: 60_000,
  });
  return (
    <SectionCard
      title="Ask me first"
      description="Above these amounts nobody else can approve. Off until you switch it on."
    >
      {limits.isPending ? (
        <Skeleton className="h-20" />
      ) : limits.isError ? (
        <ErrorState
          className="border-0"
          title="Your limits could not be loaded"
          onRetry={() => void limits.refetch()}
        />
      ) : (
        <LimitsForm key={limits.data.version} limits={limits.data} />
      )}
    </SectionCard>
  );
}

const parse = (on: boolean, text: string) => (on ? Number(text.replace(/[^\d.]/g, '')) : null);

function LimitsForm({ limits }: { limits: OwnerLimits }) {
  const client = useQueryClient();
  const [discountOn, setDiscountOn] = useState(limits.discount_over !== null);
  const [discount, setDiscount] = useState(String(limits.discount_over ?? 50000));
  const [cancelOn, setCancelOn] = useState(limits.cancel_over !== null);
  const [cancel, setCancel] = useState(String(limits.cancel_over ?? 1500000));
  const next = {
    discount_over: parse(discountOn, discount),
    cancel_over: parse(cancelOn, cancel),
    version: limits.version,
  };
  const changed =
    next.discount_over !== limits.discount_over || next.cancel_over !== limits.cancel_over;
  const wrong = [next.discount_over, next.cancel_over].some(
    (value) => value !== null && !Number.isFinite(value),
  );
  const save = useMutation({
    meta: { toast: false },
    mutationFn: () => saveOwnerLimits(next),
    onSuccess: () => {
      toast.add({ type: 'success', title: 'Your limits are saved' });
      void client.invalidateQueries({ queryKey: ['owner-limits'] });
      void client.invalidateQueries({ queryKey: ['manager-approvals'] });
    },
  });
  return (
    <form
      className="grid gap-4 md:grid-cols-2"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      <Limit
        id="owner-discount"
        label="Discounts above"
        on={discountOn}
        onToggle={setDiscountOn}
        value={discount}
        onChange={setDiscount}
        amount={next.discount_over}
        note="on one quotation"
      />
      <Limit
        id="owner-cancel"
        label="Cancelling a booking worth more than"
        on={cancelOn}
        onToggle={setCancelOn}
        value={cancel}
        onChange={setCancel}
        amount={next.cancel_over}
        note="the price of the whole booking"
      />
      {save.isError ? (
        <p role="alert" className="text-sm text-destructive md:col-span-2">
          {platformErrorText(
            save.error,
            { OWNER_LIMITS_VERSION_CONFLICT: 'These were changed elsewhere. Refresh first.' },
            'The limits were not saved. Try again.',
          )}
        </p>
      ) : null}
      {changed ? (
        <div className="md:col-span-2">
          <Button type="submit" size="sm" disabled={save.isPending || wrong}>
            {save.isPending ? 'Saving…' : 'Save limits'}
          </Button>
        </div>
      ) : null}
    </form>
  );
}

function Limit({
  id,
  label,
  on,
  onToggle,
  value,
  onChange,
  amount,
  note,
}: {
  id: string;
  label: string;
  on: boolean;
  onToggle: (on: boolean) => void;
  value: string;
  onChange: (value: string) => void;
  amount: number | null;
  note: string;
}) {
  return (
    <div className="rounded-lg border p-3">
      <div className="flex items-center justify-between gap-3">
        <Label htmlFor={id}>{label}</Label>
        <Switch checked={on} onCheckedChange={onToggle} aria-label={`${label}: ask me first`} />
      </div>
      <div className="mt-2 flex items-center gap-2">
        <span className="text-sm text-muted-foreground">₹</span>
        <Input
          id={id}
          inputMode="numeric"
          disabled={!on}
          value={value}
          maxLength={12}
          onChange={(event) => onChange(event.target.value)}
        />
      </div>
      <p className="mt-1.5 text-[11px] text-muted-foreground">
        {on && amount !== null && Number.isFinite(amount)
          ? `Waits for you above ${formatCurrency(amount)}, ${note}`
          : 'You are not asked'}
      </p>
    </div>
  );
}
