'use client';

import { SectionCard } from '@/components/shared/section-card';
import { formatCurrency, formatDate } from '@/lib/format';
import { useMyPlatformBills } from './billing-api';
import { BillCard } from './billing-sheet';

/** The Business Owner's own CRM bills. Nothing shows until Go Digital Marketing sets a price. */
export function OwnerBillsCard() {
  const { data } = useMyPlatformBills(true);
  if (!data || (!data.bills.length && data.price === null)) return null;
  return (
    <SectionCard
      title="Your CRM bills"
      description={[
        data.price === null
          ? null
          : `${formatCurrency(data.price)} ${data.cycle === 'YEARLY' ? 'a year' : 'a month'}`,
        data.trial_ends_on ? `free trial until ${formatDate(data.trial_ends_on)}` : null,
        'paid to Go Digital Marketing outside the CRM',
      ]
        .filter(Boolean)
        .join(' · ')}
    >
      <div className="grid gap-3 lg:grid-cols-2">
        {data.bills.slice(0, 6).map((bill) => (
          <BillCard key={bill.id} bill={bill} />
        ))}
        {data.bills.length ? null : <p className="text-sm text-muted-foreground">No bills yet.</p>}
      </div>
    </SectionCard>
  );
}
