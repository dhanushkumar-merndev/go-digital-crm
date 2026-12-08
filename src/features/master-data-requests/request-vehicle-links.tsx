'use client';

import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { readRpc } from '@/lib/supabase/read-rpc';
import { RequestMasterDataDialog } from './request-master-data-dialog';

const options = z.array(z.object({ id: z.uuid(), name: z.string() }));

/** "Variant missing? · Model missing?" under a vehicle picker: each opens a request. */
export function RequestVehicleLinks({
  sourceType,
}: {
  sourceType?: 'INTAKE' | 'STOCK_ORDER' | 'IMPORT';
}) {
  const [open, setOpen] = useState<'VARIANT' | 'MODEL' | null>(null);
  const models = useQuery({
    queryKey: ['request-vehicle-models'],
    queryFn: async ({ signal }) =>
      options.parse(
        await readRpc(
          createClient().from('vehicle_models').select('id,name').eq('active', true).order('name'),
          signal,
        ),
      ),
    enabled: open === 'VARIANT',
    staleTime: 5 * 60_000,
  });
  const brands = useQuery({
    queryKey: ['request-vehicle-brands'],
    queryFn: async ({ signal }) =>
      options.parse(
        await readRpc(
          createClient().from('vehicle_brands').select('id,name').order('name'),
          signal,
        ),
      ),
    enabled: open === 'MODEL',
    staleTime: 5 * 60_000,
  });
  return (
    <span className="text-[11px] font-normal text-muted-foreground">
      Not in the list?{' '}
      <button
        type="button"
        className="text-primary hover:underline"
        onClick={() => setOpen('VARIANT')}
      >
        Request a variant
      </button>{' '}
      ·{' '}
      <button
        type="button"
        className="text-primary hover:underline"
        onClick={() => setOpen('MODEL')}
      >
        Request a model
      </button>
      {open === 'VARIANT' && models.data ? (
        <RequestMasterDataDialog
          kind="VARIANT"
          models={models.data}
          sourceType={sourceType}
          onClose={() => setOpen(null)}
        />
      ) : null}
      {open === 'MODEL' && brands.data ? (
        <RequestMasterDataDialog
          kind="MODEL"
          brands={brands.data}
          sourceType={sourceType}
          onClose={() => setOpen(null)}
        />
      ) : null}
    </span>
  );
}
