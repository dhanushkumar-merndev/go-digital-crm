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
  const [open, setOpen] = useState<'VARIANT' | 'MODEL' | 'VEHICLE' | null>(null);
  // One call returns both lists; the API does not serve the model and brand tables directly.
  const lists = useQuery({
    queryKey: ['request-vehicle-options'],
    queryFn: async ({ signal }) =>
      z
        .object({ brands: options, models: options })
        .parse(await readRpc(createClient().rpc('get_vehicle_request_options'), signal)),
    enabled: open === 'VARIANT' || open === 'MODEL',
    staleTime: 5 * 60_000,
  });
  const models = { data: lists.data?.models, isPending: lists.isPending };
  const brands = { data: lists.data?.brands, isPending: lists.isPending };
  return (
    <span className="text-[11px] font-normal text-muted-foreground">
      Not in the list?{' '}
      <button
        type="button"
        className="text-primary hover:underline"
        aria-label="Request a new vehicle"
        onClick={() => setOpen('VEHICLE')}
      >
        Request a new vehicle
      </button>{' '}
      ·{' '}
      <button
        type="button"
        className="text-primary hover:underline"
        aria-label="Request a variant"
        onClick={() => setOpen('VARIANT')}
      >
        Request a variant
      </button>{' '}
      ·{' '}
      <button
        type="button"
        className="text-primary hover:underline"
        aria-label="Request a model"
        onClick={() => setOpen('MODEL')}
      >
        Request a model
      </button>
      {open === 'VARIANT' ? (
        <RequestMasterDataDialog
          kind="VARIANT"
          models={models.data ?? []}
          listLoading={models.isPending}
          sourceType={sourceType}
          onClose={() => setOpen(null)}
        />
      ) : null}
      {open === 'VEHICLE' ? (
        <RequestMasterDataDialog
          kind="VEHICLE"
          sourceType={sourceType}
          onClose={() => setOpen(null)}
        />
      ) : null}
      {open === 'MODEL' ? (
        <RequestMasterDataDialog
          kind="MODEL"
          brands={brands.data ?? []}
          listLoading={brands.isPending}
          sourceType={sourceType}
          onClose={() => setOpen(null)}
        />
      ) : null}
    </span>
  );
}
