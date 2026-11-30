'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  LoaderCircle,
  Search,
  X,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import {
  hasWorkspacePermission,
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import type { RoleKey } from '@/config/navigation/types';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import {
  globalCustomerSearchKey,
  searchAuthorizedCustomers,
} from '@/features/customers/global-customer-search-api';

function getInitials(name: string) {
  const result = name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0])
    .join('')
    .toUpperCase();
  return result || 'C';
}

function CustomerSearchDialog({
  open,
  onOpenChange,
  role,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  role: RoleKey;
}) {
  const router = useRouter();
  const workspaceSession = useWorkspaceSession();
  const [value, setValue] = useState('');
  const [page, setPage] = useState(1);
  const query = useDebouncedValue(value, 300);
  const normalizedSearch = query.normalize('NFKC').trim();
  const ready = normalizedSearch.length >= 2;

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setValue('');
      setPage(1);
    }
    onOpenChange(nextOpen);
  };

  const results = useQuery({
    queryKey: [
      ...globalCustomerSearchKey,
      ...workspaceQueryScope(workspaceSession),
      normalizedSearch,
      page,
    ],
    queryFn: ({ signal }) => searchAuthorizedCustomers({ search: normalizedSearch, page, signal }),
    enabled: open && ready,
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });

  const openCustomer = (customerId: string) => {
    handleOpenChange(false);
    router.push(`/${role}/customers/${customerId}`);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent size="lg" className="gap-0 overflow-hidden p-0">
        <DialogHeader className="border-b bg-white px-5 py-4 pr-12">
          <DialogTitle className="text-heading">Customer search</DialogTitle>
          <DialogDescription>
            Search customers you are authorized to access by name, mobile, email, or ID.
          </DialogDescription>
        </DialogHeader>

        <div className="border-b bg-slate-50/70 px-5 py-3.5">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              autoFocus
              value={value}
              onChange={(event) => {
                setValue(event.target.value);
                setPage(1);
              }}
              className="h-10 bg-white pl-9 pr-9 focus-visible:border-blue-500 focus-visible:ring-2 focus-visible:ring-blue-500/20"
              placeholder="Customer name, mobile, email, or customer ID"
              aria-label="Search authorized customers"
            />
            {results.isFetching ? (
              <LoaderCircle className="absolute right-3 top-1/2 size-4 -translate-y-1/2 animate-spin text-muted-foreground" />
            ) : value ? (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => {
                  setValue('');
                  setPage(1);
                }}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:bg-slate-100 hover:text-heading"
              >
                <X className="size-3.5" />
              </button>
            ) : null}
          </div>
        </div>

        <div className="max-h-[min(24rem,calc(100dvh-16rem))] overflow-y-auto bg-white p-4">
          {!ready ? (
            <div className="flex flex-col items-center py-7 text-center">
              <span className="grid size-10 place-items-center rounded-full bg-blue-50 text-blue-600">
                <Search className="size-4" />
              </span>
              <p className="mt-3 text-sm font-semibold text-heading">Find a customer</p>
              <p className="mt-1 max-w-sm text-xs leading-relaxed text-muted-foreground">
                Enter at least two characters to search your authorized customer records.
              </p>
              <div className="mt-3 flex flex-wrap justify-center gap-1.5">
                {['Name', 'Mobile number', 'Email', 'Customer ID'].map((hint) => (
                  <span
                    key={hint}
                    className="rounded-md border border-slate-200/80 bg-slate-50 px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
                  >
                    {hint}
                  </span>
                ))}
              </div>
            </div>
          ) : results.isError ? (
            <div className="flex flex-col items-center py-8 text-center">
              <span className="grid size-10 place-items-center rounded-full bg-rose-50 text-rose-600">
                <CircleAlert className="size-4" />
              </span>
              <p className="mt-3 text-sm font-semibold text-heading">Search unavailable</p>
              <p className="mt-1 text-xs text-muted-foreground">
                Customer search is unavailable right now. Try again in a moment.
              </p>
            </div>
          ) : results.data?.records.length ? (
            <div className="space-y-1.5">
              {results.data.records.map((record) => (
                <button
                  key={record.id}
                  type="button"
                  className="group flex w-full cursor-pointer items-center gap-3 rounded-xl border border-border/80 bg-white px-3.5 py-2.5 text-left transition-colors hover:border-blue-200 hover:bg-blue-50/40 focus-visible:border-blue-500 focus-visible:bg-blue-50/40 focus-visible:outline-none"
                  onClick={() => openCustomer(record.id)}
                >
                  <span className="grid size-9 shrink-0 place-items-center rounded-full bg-blue-50 text-xs font-semibold text-blue-700">
                    {getInitials(record.full_name)}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-semibold text-heading">
                      {record.full_name}
                    </span>
                    <span className="mt-0.5 block truncate text-xs tabular-nums text-muted-foreground">
                      {[record.primary_phone, record.primary_email].filter(Boolean).join(' · ') ||
                        'No primary contact'}
                    </span>
                  </span>
                  <ArrowUpRight className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-blue-600" />
                </button>
              ))}
            </div>
          ) : results.isPending ? (
            <div className="space-y-2" aria-label="Searching customers">
              <div className="h-14 animate-pulse rounded-xl bg-slate-100" />
              <div className="h-14 animate-pulse rounded-xl bg-slate-100" />
              <div className="h-14 animate-pulse rounded-xl bg-slate-100" />
            </div>
          ) : (
            <div className="flex flex-col items-center py-8 text-center">
              <span className="grid size-10 place-items-center rounded-full bg-slate-100 text-muted-foreground">
                <Search className="size-4" />
              </span>
              <p className="mt-3 text-sm font-semibold text-heading">No matching customers</p>
              <p className="mt-1 text-xs text-muted-foreground">
                No authorized customers match “{normalizedSearch}”.
              </p>
            </div>
          )}
        </div>

        {ready && results.data ? (
          <div className="flex items-center justify-between border-t bg-slate-50/60 px-5 py-3">
            <Button
              variant="outline"
              size="sm"
              className="bg-white"
              disabled={page === 1 || results.isFetching}
              onClick={() => setPage((current) => current - 1)}
            >
              <ChevronLeft className="size-4" /> Previous
            </Button>
            <span className="text-xs font-medium tabular-nums text-muted-foreground">
              Page {page}
            </span>
            <Button
              variant="outline"
              size="sm"
              className="bg-white"
              disabled={!results.data.has_next || results.isFetching}
              onClick={() => setPage((current) => current + 1)}
            >
              Next <ChevronRight className="size-4" />
            </Button>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

export function GlobalCustomerSearch({ role }: { role: RoleKey }) {
  const workspaceSession = useWorkspaceSession();
  const [open, setOpen] = useState(false);
  const canSearch =
    Boolean(workspaceSession?.organizationId) &&
    hasWorkspacePermission(workspaceSession, 'customer.view');

  useEffect(() => {
    if (!canSearch) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [canSearch]);

  if (!canSearch) return null;

  return (
    <>
      <Button
        variant="outline"
        className="hidden h-9 w-full max-w-[360px] justify-start gap-2 bg-slate-50 px-3 text-xs font-normal text-muted-foreground md:flex"
        onClick={() => setOpen(true)}
        aria-label="Search customers"
      >
        <Search className="size-4" />
        <span className="flex-1 text-left">Search customers</span>
        <kbd className="rounded border bg-white px-1.5 py-0.5 text-[10px] text-muted-foreground">
          ⌘ K
        </kbd>
      </Button>
      <CustomerSearchDialog open={open} onOpenChange={setOpen} role={role} />
    </>
  );
}
