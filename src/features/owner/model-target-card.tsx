'use client';

import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { EChart } from '@/components/charts/e-chart';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { fetchTenantTargetConfiguration } from '@/features/administration/tenant-target-configuration-api';

/**
 * Per-model unit targets for one showroom. Reuses the Client Admin target RPC
 * (read-only for the Business Owner) so model matching lives in one place.
 */
export function ModelTargetCard({
  branchId,
  branchName,
  month,
}: {
  branchId: string | null;
  branchName: string | undefined;
  month: string;
}) {
  const session = useWorkspaceSession();
  const monthKey = month.slice(0, 7);
  const models = useQuery({
    queryKey: ['business-model-targets', ...workspaceQueryScope(session), monthKey, branchId],
    queryFn: ({ signal }) =>
      fetchTenantTargetConfiguration({
        month: monthKey,
        branchId,
        search: '',
        page: 1,
        pageSize: 100,
        signal,
      }),
    enabled: Boolean(branchId),
    staleTime: 60_000,
  });
  const rows = useMemo(
    () =>
      (models.data?.records ?? [])
        .filter((row) => row.target_units > 0 || row.booked_units > 0)
        .sort((left, right) => right.target_units - left.target_units)
        .slice(0, 12)
        .map((row) => ({ name: row.name, value: row.booked_units, secondary: row.target_units })),
    [models.data],
  );
  const body = !branchId
    ? 'Select a showroom above to see its target and bookings for each model.'
    : models.isPending
      ? 'Loading model targets…'
      : models.isError
        ? 'Model targets could not be loaded. Model targets need an organisation-wide owner session with MFA.'
        : !rows.length
          ? 'No model targets or matched bookings for this showroom this month.'
          : null;
  return (
    <Card className="shadow-none">
      <CardHeader className="pb-2">
        <CardTitle className="text-base">
          Model targets{branchName ? ` — ${branchName}` : ''}
        </CardTitle>
        <CardDescription>Booked units against the unit target for each model.</CardDescription>
      </CardHeader>
      <CardContent>
        {body ? (
          <div className="flex h-72 items-center justify-center text-center text-sm text-muted-foreground">
            {body}
          </div>
        ) : (
          <EChart kind="bar" data={rows} seriesNames={['Booked', 'Target']} />
        )}
      </CardContent>
    </Card>
  );
}
