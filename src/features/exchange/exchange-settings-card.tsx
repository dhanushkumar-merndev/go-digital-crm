'use client';

import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { FormDialogField } from '@/components/shared/form-dialog';
import { ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import {
  fetchExchangeSettings,
  inspectionCategoryLabels,
  rupees,
  saveExchangeSettings,
  type ExchangeSettings,
} from './exchange-api';
import { dateTime, numberOrNull, useExchangeAction } from './exchange-shared';

/**
 * The Exchange Manager's settings: the price an executive may offer without approval, how long an
 * offer stays valid, and which inspection points new inspections use. Saved per dealership.
 */
export function ExchangeSettingsCard() {
  const session = useWorkspaceSession();
  const query = useQuery({
    queryKey: ['exchange-settings', ...workspaceQueryScope(session)],
    queryFn: ({ signal }) => fetchExchangeSettings(signal),
    retry: retryRpcRead,
  });
  if (query.isPending) return <Skeleton className="h-64 rounded-xl" />;
  if (query.isError || !query.data)
    return (
      <ErrorState
        title="Exchange settings could not be loaded"
        reference="GDM-EXCHANGE-SETTINGS"
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );
  return <SettingsForm key={query.data.version} settings={query.data} />;
}

function SettingsForm({ settings }: { settings: ExchangeSettings }) {
  const [limit, setLimit] = useState(String(settings.approval_limit ?? 0));
  const [validDays, setValidDays] = useState(String(settings.offer_valid_days));
  const [enabled, setEnabled] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(settings.points.map((point) => [point.code, point.enabled])),
  );
  const save = useExchangeAction(saveExchangeSettings, 'Exchange settings saved');
  const limitValue = numberOrNull(limit);
  const daysValue = numberOrNull(validDays);
  const valid =
    limitValue !== null &&
    limitValue >= 0 &&
    daysValue !== null &&
    daysValue >= 1 &&
    daysValue <= 60;
  const categories = Array.from(new Set(settings.points.map((point) => point.category)));
  const onCount = Object.values(enabled).filter(Boolean).length;
  return (
    <SectionCard
      title="Exchange settings"
      description={
        settings.updated_by_name
          ? `Last changed by ${settings.updated_by_name}, ${dateTime(settings.updated_at)}`
          : 'Exchange Manager only'
      }
      action={
        <Button
          size="sm"
          disabled={!valid || save.isPending}
          onClick={() =>
            save.mutate({
              version: settings.version,
              approvalLimit: limitValue ?? 0,
              offerValidDays: daysValue ?? 7,
              disabledPoints: Object.entries(enabled)
                .filter(([, on]) => !on)
                .map(([code]) => code),
            })
          }
        >
          Save settings
        </Button>
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <FormDialogField label="Offer without approval up to (₹)" required>
          <Input
            inputMode="numeric"
            value={limit}
            onChange={(event) => setLimit(event.target.value)}
          />
          <p className="mt-1 text-[11px] text-muted-foreground">
            An executive&apos;s price above {limitValue !== null ? rupees(limitValue) : 'this'}{' '}
            waits for your approval.
          </p>
        </FormDialogField>
        <FormDialogField label="Offer valid for (days)" required>
          <Input
            inputMode="numeric"
            value={validDays}
            onChange={(event) => setValidDays(event.target.value)}
          />
          <p className="mt-1 text-[11px] text-muted-foreground">
            The default “valid till” on a new offer (1–60 days).
          </p>
        </FormDialogField>
      </div>
      <div className="mt-4 border-t border-slate-100 pt-3">
        <p className="mb-2 text-xs font-semibold text-heading">
          Inspection points · {onCount} of {settings.points.length} used
        </p>
        <p className="mb-3 text-[11px] text-muted-foreground">
          Points switched off are left out of new inspections. Inspections already started keep
          their points.
        </p>
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {categories.map((category) => {
            const categoryPoints = settings.points.filter((point) => point.category === category);
            const categoryOn = categoryPoints.filter((point) => enabled[point.code] ?? true).length;
            return (
              <div key={category}>
                <p className="mb-1 flex items-center justify-between text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  <span>{inspectionCategoryLabels[category] ?? category}</span>
                  <span className="font-normal tabular-nums">
                    {categoryOn}/{categoryPoints.length}
                  </span>
                </p>
                <ul className="space-y-1">
                  {categoryPoints.map((point) => (
                    <li
                      key={point.code}
                      className="flex items-center justify-between gap-2 text-sm"
                    >
                      <span className="text-heading">{point.label}</span>
                      <Switch
                        aria-label={point.label}
                        checked={enabled[point.code] ?? true}
                        onCheckedChange={(checked) =>
                          setEnabled((current) => ({ ...current, [point.code]: checked }))
                        }
                      />
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </div>
      </div>
    </SectionCard>
  );
}
