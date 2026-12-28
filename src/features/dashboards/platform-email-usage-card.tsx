'use client';

import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { SectionCard } from '@/components/shared/section-card';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { createClient } from '@/lib/supabase/client';

const usageSchema = z.object({
  own_brevo_connected: z.boolean(),
  price_paise: z.coerce.number().int(),
  emails_this_month: z.coerce.number().int(),
  paise_this_month: z.coerce.number().int(),
});

const rupees = (paise: number) =>
  `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;

/**
 * Customer email sent from the platform account this month and what it cost in Credits
 * (product decision 2026-12-04). With the dealership's own Brevo connected, email costs
 * no Credits.
 */
export function PlatformEmailUsageCard({ className }: { className?: string }) {
  const query = useQuery({
    queryKey: ['my-platform-email-usage'],
    staleTime: 60_000,
    queryFn: async ({ signal }) => {
      const { data, error } = await createClient()
        .rpc('get_my_platform_email_usage')
        .abortSignal(signal);
      if (error) throw error;
      return usageSchema.parse(data);
    },
  });
  const data = query.data;
  return (
    <SectionCard
      title="Platform email"
      description="Customer email sent from the Go Digital account, charged from Credits."
      action={
        data ? (
          <Badge variant={data.own_brevo_connected ? 'success' : 'secondary'}>
            {data.own_brevo_connected ? 'Own Brevo connected' : 'Using platform Credits'}
          </Badge>
        ) : undefined
      }
      className={className}
    >
      {query.isPending ? <Skeleton className="h-16 w-full" /> : null}
      {query.isError ? (
        <p className="text-sm text-muted-foreground">Email usage is unavailable right now.</p>
      ) : null}
      {data ? (
        <div className="space-y-1.5 text-sm">
          <p className="font-medium tabular-nums text-heading">
            {data.emails_this_month.toLocaleString('en-IN')} emails this month ·{' '}
            {rupees(data.paise_this_month)} in Credits
          </p>
          <p className="text-xs text-muted-foreground">
            {data.own_brevo_connected
              ? 'Your own Brevo is connected: email goes from your account and uses no Credits.'
              : `Each email costs ${rupees(data.price_paise)}. Connect your own Brevo under Integrations to send at no Credit cost. Drip campaigns need your own Brevo.`}
          </p>
        </div>
      ) : null}
    </SectionCard>
  );
}
