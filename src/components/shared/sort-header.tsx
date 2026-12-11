'use client';

import { flexRender, type Header, type RowData } from '@tanstack/react-table';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { cn } from '@/lib/utils';

declare module '@tanstack/react-table' {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  interface ColumnMeta<TData extends RowData, TValue> {
    /** The list's own server sort keys for this column; makes the header sortable. */
    sort?: { desc: string; asc: string };
  }
}

/**
 * A column's header: a SortHeader when the column declares `meta.sort`, else its
 * plain header. The keys must be ones the list's RPC accepts.
 */
export function renderSortableHeader<TData, Sort extends string>(
  header: Header<TData, unknown>,
  sort: Sort,
  onSort: (sort: Sort) => void,
) {
  const keys = header.column.columnDef.meta?.sort;
  const label = header.column.columnDef.header;
  if (!keys || typeof label !== 'string') {
    return flexRender(header.column.columnDef.header, header.getContext());
  }
  return (
    <SortHeader
      label={label}
      sort={sort}
      keys={keys as { desc: Sort; asc: Sort }}
      onSort={onSort}
    />
  );
}

/**
 * A table header that sorts its column on the server. The first click puts the
 * newest (or largest) first, the next flips it. `keys` are the list's own sort
 * keys, so the request goes through the RPC's whitelist.
 */
export function SortHeader<Sort extends string>({
  label,
  sort,
  keys,
  onSort,
}: {
  label: string;
  sort: Sort;
  keys: { desc: Sort; asc: Sort };
  onSort: (sort: Sort) => void;
}) {
  const direction = sort === keys.desc ? 'desc' : sort === keys.asc ? 'asc' : null;
  const next = direction === 'desc' ? keys.asc : keys.desc;
  return (
    <button
      type="button"
      className={cn(
        '-mx-1.5 inline-flex items-center gap-1 rounded px-1.5 py-1 uppercase tracking-wide hover:bg-slate-200/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        direction && 'text-blue-700',
      )}
      aria-label={`${label}, ${
        direction === 'desc' ? 'newest first' : direction === 'asc' ? 'oldest first' : 'not sorted'
      }. Switch to ${next === keys.desc ? 'newest' : 'oldest'} first.`}
      title={direction === 'desc' ? 'Newest first' : direction === 'asc' ? 'Oldest first' : 'Sort'}
      onClick={() => onSort(next)}
    >
      {label}
      {direction === 'asc' ? (
        <ArrowUp className="size-3" />
      ) : (
        <ArrowDown className={cn('size-3', !direction && 'opacity-40')} />
      )}
    </button>
  );
}
