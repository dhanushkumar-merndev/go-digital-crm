'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CarFront, Pencil, Plus, Search, ShieldCheck, Trash2, X } from 'lucide-react';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { CompetitorCatalogSkeleton } from '@/components/skeletons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import type { PageSpec } from '@/lib/domain';
import {
  fetchCompetitorProfiles,
  saveCompetitorProfile,
  type CompetitorProfile,
} from './competitor-catalog-api';
/** `saved` is the stored value, sent back untouched unless its text was edited. */
type SpecRow = { key: string; value: string; saved?: unknown };

function specText(value: unknown) {
  if (value === null || value === undefined) return '';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

const empty = {
  manufacturer: '',
  model: '',
  variant: '',
  fuelType: '',
  price: '',
  specs: [] as SpecRow[],
  advantages: '',
};
export function CompetitorCatalogWorkspace({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<CompetitorProfile | null | undefined>(undefined);
  const [form, setForm] = useState(empty);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'ACTIVE' | 'INACTIVE'>('ALL');
  const query = useQuery({
    queryKey: ['competitor-catalog', ...workspaceQueryScope(session)],
    queryFn: ({ signal }) => fetchCompetitorProfiles(signal),
    staleTime: 60_000,
  });
  const open = (profile?: CompetitorProfile) => {
    setSelected(profile ?? null);
    setForm(
      profile
        ? {
            manufacturer: profile.manufacturer,
            model: profile.model,
            variant: profile.variant,
            fuelType: profile.fuel_type ?? '',
            price: profile.ex_showroom_price?.toString() ?? '',
            specs: Object.entries(profile.specifications ?? {}).map(([key, value]) => ({
              key,
              value: specText(value),
              saved: value,
            })),
            advantages: profile.advantages.join('\n'),
          }
        : empty,
    );
  };
  const save = useMutation({
    meta: { toast: false },
    mutationFn: () => {
      const specifications: Record<string, unknown> = {};
      for (const row of form.specs) {
        const key = row.key.trim();
        if (!key) continue;
        const untouched = row.saved !== undefined && row.value === specText(row.saved);
        specifications[key] = untouched ? row.saved : row.value.trim();
      }
      return saveCompetitorProfile({
        id: selected?.id,
        manufacturer: form.manufacturer,
        model: form.model,
        variant: form.variant,
        fuelType: form.fuelType,
        price: form.price === '' ? null : Number(form.price),
        specifications,
        advantages: form.advantages
          .split('\n')
          .map((value) => value.trim())
          .filter(Boolean),
        active: selected?.active ?? true,
        requestId: crypto.randomUUID(),
      });
    },
    onSuccess: async () => {
      setSelected(undefined);
      await queryClient.invalidateQueries({ queryKey: ['competitor-catalog'] });
      toast.add({
        type: 'success',
        title: 'Competitor profile saved',
        description: 'The sales comparison uses it from now on.',
      });
    },
    onError: () =>
      toast.add({
        type: 'error',
        title: 'Profile was not saved',
        description: 'Check the required vehicle fields and try again.',
      }),
  });
  const complete =
    [form.manufacturer, form.model, form.variant].every((value) => value.trim()) &&
    (form.price === '' || Number(form.price) >= 0);
  if (query.isPending) return <CompetitorCatalogSkeleton />;
  if (query.isError || !query.data)
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          title="Competitor catalog is unavailable"
          description="Confirm your permission and try again."
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </PageShell>
    );
  const profiles = query.data;
  const term = search.trim().toLowerCase();
  const visible = profiles.filter((profile) => {
    if (statusFilter === 'ACTIVE' && !profile.active) return false;
    if (statusFilter === 'INACTIVE' && profile.active) return false;
    if (!term) return true;
    return `${profile.manufacturer} ${profile.model} ${profile.variant} ${profile.fuel_type ?? ''}`
      .toLowerCase()
      .includes(term);
  });
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        actions={
          <Button onClick={() => open()}>
            <Plus className="size-4" /> Add profile
          </Button>
        }
      />
      <KpiGrid
        metrics={[
          {
            label: 'Profiles',
            value: String(profiles.length),
            icon: CarFront,
            tone: 'bg-blue-50 text-blue-700',
          },
          {
            label: 'Active',
            value: String(profiles.filter((profile) => profile.active).length),
            icon: ShieldCheck,
            tone: 'bg-emerald-50 text-emerald-700',
          },
          {
            label: 'Scope',
            value: 'Tenant',
            helper: 'No shared competitor data',
            icon: CarFront,
            tone: 'bg-slate-50 text-slate-600',
          },
        ]}
      />
      <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
        <CardHeader className="gap-3 border-b p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <CardTitle className="text-base">Private competitor reference notes</CardTitle>
              <p className="mt-0.5 text-xs text-muted-foreground">
                These reference profiles stay private. Competitor Compare uses vehicle models from
                CRM Configuration.
              </p>
            </div>
            <UnderlineTabs
              ariaLabel="Competitor profile status"
              value={statusFilter}
              onValueChange={(value) => setStatusFilter(value as typeof statusFilter)}
              tabs={[
                { value: 'ALL', label: 'All', count: profiles.length },
                {
                  value: 'ACTIVE',
                  label: 'Active',
                  count: profiles.filter((p) => p.active).length,
                },
                {
                  value: 'INACTIVE',
                  label: 'Inactive',
                  count: profiles.filter((p) => !p.active).length,
                },
              ]}
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-56 flex-1 sm:max-w-sm">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                className="bg-white pl-9 pr-8"
                placeholder="Search make, model, variant or fuel"
              />
              {search ? (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => setSearch('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100"
                >
                  <X className="size-3.5" />
                </button>
              ) : null}
            </div>
            {search || statusFilter !== 'ALL' ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setSearch('');
                  setStatusFilter('ALL');
                }}
              >
                Clear filters
              </Button>
            ) : null}
          </div>
        </CardHeader>
        <CardContent className="overflow-x-auto p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Vehicle</TableHead>
                <TableHead>Fuel</TableHead>
                <TableHead>Ex-showroom price</TableHead>
                <TableHead>Advantages</TableHead>
                <TableHead>Status</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {visible.map((profile) => (
                <TableRow
                  key={profile.id}
                  className="cursor-pointer hover:bg-slate-50/80"
                  onClick={() => open(profile)}
                >
                  <TableCell className="font-medium">
                    {profile.manufacturer} {profile.model}
                    <p className="text-xs text-muted-foreground">{profile.variant}</p>
                  </TableCell>
                  <TableCell>{profile.fuel_type ?? '—'}</TableCell>
                  <TableCell>
                    {profile.ex_showroom_price
                      ? new Intl.NumberFormat('en-IN', {
                          style: 'currency',
                          currency: 'INR',
                          maximumFractionDigits: 0,
                        }).format(profile.ex_showroom_price)
                      : '—'}
                  </TableCell>
                  <TableCell>{profile.advantages.length}</TableCell>
                  <TableCell>
                    <Badge variant={profile.active ? 'success' : 'secondary'}>
                      {profile.active ? 'Active' : 'Inactive'}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-right" onClick={(event) => event.stopPropagation()}>
                    <Button size="sm" variant="outline" onClick={() => open(profile)}>
                      <Pencil className="size-3.5" /> Edit
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
              {!visible.length ? (
                <TableRow>
                  <TableCell
                    colSpan={6}
                    className="py-10 text-center text-sm text-muted-foreground"
                  >
                    {profiles.length
                      ? 'No competitor profile matches your filter.'
                      : 'Add a verified competitor profile before Sales Consultants use comparison.'}
                  </TableCell>
                </TableRow>
              ) : null}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
      <Dialog
        open={selected !== undefined}
        onOpenChange={(openState) => !openState && !save.isPending && setSelected(undefined)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {selected ? 'Edit competitor profile' : 'Add competitor profile'}
            </DialogTitle>
            <DialogDescription>
              Enter verified manufacturer details for Sales comparison.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <Label className="grid gap-1.5">
                Manufacturer
                <Input
                  value={form.manufacturer}
                  onChange={(event) => setForm({ ...form, manufacturer: event.target.value })}
                />
              </Label>
              <Label className="grid gap-1.5">
                Model
                <Input
                  value={form.model}
                  onChange={(event) => setForm({ ...form, model: event.target.value })}
                />
              </Label>
              <Label className="grid gap-1.5">
                Variant
                <Input
                  value={form.variant}
                  onChange={(event) => setForm({ ...form, variant: event.target.value })}
                />
              </Label>
              <Label className="grid gap-1.5">
                Fuel type
                <Input
                  value={form.fuelType}
                  onChange={(event) => setForm({ ...form, fuelType: event.target.value })}
                />
              </Label>
            </div>
            <Label className="grid gap-1.5">
              Ex-showroom price
              <Input
                type="number"
                min="0"
                value={form.price}
                onChange={(event) => setForm({ ...form, price: event.target.value })}
              />
            </Label>
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <Label>Specifications</Label>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 text-xs"
                  onClick={() =>
                    setForm({ ...form, specs: [...form.specs, { key: '', value: '' }] })
                  }
                >
                  <Plus className="size-3" /> Add spec
                </Button>
              </div>
              {form.specs.length ? (
                <div className="space-y-2 rounded-md border p-2.5">
                  {form.specs.map((row, index) => (
                    <div key={index} className="grid grid-cols-[1fr_1fr_auto] items-center gap-2">
                      <Input
                        value={row.key}
                        placeholder="Feature (e.g. Mileage)"
                        onChange={(event) =>
                          setForm({
                            ...form,
                            specs: form.specs.map((item, position) =>
                              position === index ? { ...item, key: event.target.value } : item,
                            ),
                          })
                        }
                      />
                      <Input
                        value={row.value}
                        placeholder="Value (e.g. 21 km/l)"
                        onChange={(event) =>
                          setForm({
                            ...form,
                            specs: form.specs.map((item, position) =>
                              position === index ? { ...item, value: event.target.value } : item,
                            ),
                          })
                        }
                      />
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        className="size-8"
                        aria-label="Remove specification"
                        onClick={() =>
                          setForm({
                            ...form,
                            specs: form.specs.filter((_, position) => position !== index),
                          })
                        }
                      >
                        <Trash2 className="size-3.5 text-muted-foreground" />
                      </Button>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  No key specs added yet. Click &ldquo;Add spec&rdquo; to list engine, mileage or
                  safety specs.
                </p>
              )}
            </div>
            <Label className="grid gap-1.5">
              Advantages (one per line)
              <Textarea
                value={form.advantages}
                onChange={(event) => setForm({ ...form, advantages: event.target.value })}
              />
            </Label>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setSelected(undefined)}>
              Cancel
            </Button>
            <Button disabled={save.isPending || !complete} onClick={() => save.mutate()}>
              {save.isPending ? 'Saving…' : 'Save profile'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </PageShell>
  );
}
