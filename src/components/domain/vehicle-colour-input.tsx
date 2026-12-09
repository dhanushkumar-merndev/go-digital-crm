'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { SearchSelect } from '@/components/ui/search-select';
import { Button } from '@/components/ui/button';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import { fetchVehicleColourOptions } from '@/features/administration/master-data-workspace-api';
import { RequestMasterDataDialog } from '@/features/master-data-requests/request-master-data-dialog';

/** Preserve an existing colour snapshot even when its master was renamed/disabled. */
export function VehicleColourInput({
  name = 'color',
  defaultValue = '',
  sourceType,
  sourceId,
}: {
  name?: string;
  defaultValue?: string;
  /** The record the colour is for, so an approved request can fill it in. */
  sourceType?: 'STOCK_UNIT' | 'STOCK_ORDER' | 'INTAKE';
  sourceId?: string;
}) {
  const [requesting, setRequesting] = useState(false);
  const session = useWorkspaceSession();
  const [value, setValue] = useState(defaultValue);
  const [search, setSearch] = useState('');
  const term = useDebouncedValue(search, 300);
  const colours = useQuery({
    queryKey: ['vehicle-colour-options', ...workspaceQueryScope(session), term],
    queryFn: ({ signal }) => fetchVehicleColourOptions(term, signal),
  });
  const options = (colours.data ?? []).map((row) => ({ value: row.name, label: row.name }));
  if (value && !options.some((row) => row.value === value))
    options.unshift({ value, label: value });
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <input type="hidden" name={name} value={value} />
      <div className="min-w-[160px] flex-1">
        <SearchSelect
          value={value}
          onValueChange={setValue}
          options={options}
          search={search}
          onSearchChange={setSearch}
          isPending={colours.isPending}
          isFetching={colours.isFetching}
          isError={colours.isError}
          aria-label="Vehicle colour"
          placeholder="Select colour"
          searchPlaceholder="Search colours…"
          emptyMessage="This colour is not in the list yet. Use Request it to ask for it."
        />
      </div>
      {value && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-8 shrink-0 px-2 text-xs"
          onClick={() => setValue('')}
        >
          Clear
        </Button>
      )}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-8 shrink-0 px-2 text-xs text-primary"
        onClick={() => setRequesting(true)}
      >
        Request it
      </Button>
      {requesting ? (
        <RequestMasterDataDialog
          kind="COLOUR"
          initialName={search}
          sourceType={sourceType}
          sourceId={sourceId}
          onClose={() => setRequesting(false)}
        />
      ) : null}
    </div>
  );
}
