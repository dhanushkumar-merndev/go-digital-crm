'use client';

import { useState } from 'react';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import type { PageSpec } from '@/lib/domain';
import { AccessoryCatalogueItems } from '@/features/accessories/accessories-catalogue';
import { AccessoryBranchStockPanel, AccessoryMovementPanel } from './accessory-stock-panels';

type AccessoryTab = 'stock' | 'catalogue' | 'movements';

/**
 * Inventory's view of accessories (owner plan 2026-12-17): read only. Fitting jobs, supplier
 * orders, counter sales and the catalogue moved to the Accessories desk; Inventory still sees what
 * each branch holds, the catalogue and every stock movement.
 */
export function AccessoriesWorkspace({ spec }: { spec: PageSpec }) {
  const [tab, setTab] = useState<AccessoryTab>('stock');
  return (
    <PageShell>
      <PageHeader
        spec={{
          ...spec,
          primaryAction: undefined,
          description:
            'Accessory stock in each branch, the catalogue and every movement. The Accessories desk fits, orders and sells them.',
        }}
      />
      <UnderlineTabs
        ariaLabel="Accessories views"
        value={tab}
        onValueChange={setTab}
        tabs={[
          { value: 'stock', label: 'Branch stock' },
          { value: 'catalogue', label: 'Catalogue' },
          { value: 'movements', label: 'Movements' },
        ]}
      />
      {tab === 'stock' ? <AccessoryBranchStockPanel /> : null}
      {tab === 'catalogue' ? <AccessoryCatalogueItems /> : null}
      {tab === 'movements' ? <AccessoryMovementPanel /> : null}
    </PageShell>
  );
}
