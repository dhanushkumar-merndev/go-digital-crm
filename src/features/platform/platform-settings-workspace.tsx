'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { usePathname, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { DealershipDetailSkeleton } from '@/components/skeletons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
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
import { Switch } from '@/components/ui/switch';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import type { PageSpec } from '@/lib/domain';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import {
  fetchPlatformSettings,
  saveOnboardingDocumentType,
  saveSeatDefault,
  setPlatformSetting,
  type OnboardingDocumentType,
  type PlatformSettings,
} from './platform-settings-api';

type View = 'general' | 'onboarding' | 'seats';
const dateTime = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' });

function errorText(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  if (message === 'INVALID_PLATFORM_SETTING') return 'That value is outside the allowed range.';
  if (message === 'PLATFORM_ADMIN_REQUIRED') return 'Try again.';
  return 'The change could not be saved.';
}

function useInvalidate() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: ['platform-settings'] });
}

/** One number setting with its own Save, range and last change. */
function NumberSetting({
  settings,
  settingKey,
  label,
  help,
  min,
  max,
  suffix,
}: {
  settings: PlatformSettings['settings'];
  settingKey: string;
  label: string;
  help: string;
  min: number;
  max: number;
  suffix: string;
}) {
  const invalidate = useInvalidate();
  const current = settings[settingKey];
  const [value, setValue] = useState(String(current?.value ?? ''));
  const parsed = Number(value);
  const valid = Number.isInteger(parsed) && parsed >= min && parsed <= max;
  const save = useMutation({
    mutationFn: () => setPlatformSetting(settingKey, parsed),
    onSuccess: () => {
      toast.add({ type: 'success', title: `${label} saved` });
      void invalidate();
    },
    onError: (error) =>
      toast.add({ type: 'error', title: 'Not saved', description: errorText(error) }),
  });
  return (
    <div className="grid gap-2 border-b py-4 last:border-0 md:grid-cols-[1fr_auto] md:items-center">
      <div>
        <Label htmlFor={settingKey}>{label}</Label>
        <p className="text-xs text-muted-foreground">{help}</p>
        {current?.updated_by ? (
          <p className="text-[11px] text-muted-foreground">
            Changed by {current.updated_by} · {dateTime.format(new Date(current.updated_at))}
          </p>
        ) : null}
      </div>
      <div className="flex items-center gap-2">
        <Input
          id={settingKey}
          type="number"
          min={min}
          max={max}
          step={1}
          className="w-32"
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
        <span className="w-16 text-xs text-muted-foreground">{suffix}</span>
        <Button
          size="sm"
          disabled={!valid || save.isPending || parsed === current?.value}
          onClick={() => save.mutate()}
        >
          Save
        </Button>
      </div>
    </div>
  );
}

/** Authenticator codes for every role on the platform, on or off. */
function AuthenticatorSetting({ settings }: { settings: PlatformSettings['settings'] }) {
  const invalidate = useInvalidate();
  const [confirming, setConfirming] = useState(false);
  const current = settings.authenticator_code_enforced;
  const enforced = current?.value !== false;
  const save = useMutation({
    mutationFn: () => setPlatformSetting('authenticator_code_enforced', !enforced),
    onSuccess: () => {
      setConfirming(false);
      toast.add({
        type: 'success',
        title: enforced ? 'Authenticator codes are off' : 'Authenticator codes are on',
      });
      void invalidate();
    },
    onError: (error) =>
      toast.add({ type: 'error', title: 'Not saved', description: errorText(error) }),
  });
  return (
    <SectionCard
      title="Authenticator code"
      description="A 6-digit code after the password, for admins and the roles a dealership chose."
    >
      <div className="flex items-center justify-between gap-4">
        <div>
          <Label htmlFor="authenticator-code">Ask for the code</Label>
          <p className="text-xs text-muted-foreground">
            {enforced
              ? 'On. Super Admin, Business Owner, Client Admin, System Administrator and GM are always asked.'
              : 'Off. Every role on the platform signs in with email and password only.'}
          </p>
          {current?.updated_by ? (
            <p className="text-[11px] text-muted-foreground">
              Changed by {current.updated_by} · {dateTime.format(new Date(current.updated_at))}
            </p>
          ) : null}
        </div>
        <Switch
          id="authenticator-code"
          checked={enforced}
          disabled={save.isPending}
          onCheckedChange={() => setConfirming(true)}
        />
      </div>
      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent size="md">
          <DialogHeader>
            <DialogTitle>
              {enforced ? 'Turn authenticator codes off?' : 'Turn authenticator codes on?'}
            </DialogTitle>
            <DialogDescription>
              {enforced
                ? 'Anyone who has an admin password can then sign in, in every dealership and here. Codes already set up are kept.'
                : 'You and every admin will be asked for the code on the next page. Anyone without an authenticator app sets one up first, on the website.'}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button
              variant={enforced ? 'destructive' : 'default'}
              disabled={save.isPending}
              onClick={() => save.mutate()}
            >
              {enforced ? 'Turn off for everyone' : 'Turn on for everyone'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SectionCard>
  );
}

function GeneralTab({ settings }: { settings: PlatformSettings['settings'] }) {
  const invalidate = useInvalidate();
  const contact = (settings.support_contact?.value ?? {}) as {
    email?: string | null;
    phone?: string | null;
    hours?: string | null;
  };
  const [email, setEmail] = useState(contact.email ?? '');
  const [phone, setPhone] = useState(contact.phone ?? '');
  const [hours, setHours] = useState(contact.hours ?? '');
  const saveContact = useMutation({
    mutationFn: () =>
      setPlatformSetting('support_contact', {
        email: email.trim() || null,
        phone: phone.trim() || null,
        hours: hours.trim() || null,
      }),
    onSuccess: () => {
      toast.add({ type: 'success', title: 'Support contact saved' });
      void invalidate();
    },
    onError: (error) =>
      toast.add({ type: 'error', title: 'Not saved', description: errorText(error) }),
  });
  return (
    <div className="grid gap-5 xl:grid-cols-2">
      <SectionCard
        title="Limits and defaults"
        description="Each change applies at once and is recorded in the audit log."
      >
        <NumberSetting
          settings={settings}
          settingKey="support_session_max_minutes"
          label="Longest support session"
          help="The most a support request may ask for. One hour is the hard ceiling."
          min={5}
          max={60}
          suffix="minutes"
        />
        <NumberSetting
          settings={settings}
          settingKey="low_credit_threshold"
          label="Low Credits warning"
          help="Dealerships below this balance are flagged on the Credits pages and the dashboard."
          min={0}
          max={10_000_000}
          suffix="Credits"
        />
        <NumberSetting
          settings={settings}
          settingKey="onboarding_review_days"
          label="Onboarding review time"
          help="What the Business Owner is told while their submission is under review."
          min={1}
          max={30}
          suffix="days"
        />
        <NumberSetting
          settings={settings}
          settingKey="default_retention_days"
          label="Days a deleted dealership is kept"
          help="Pre-filled when a dealership is soft deleted. Each request can still choose."
          min={30}
          max={3650}
          suffix="days"
        />
      </SectionCard>
      <div className="grid content-start gap-5">
        <AuthenticatorSetting settings={settings} />
        <SectionCard
          title="Support contact"
          description="Shown to Business Owners while onboarding is under review."
        >
          <div className="grid gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="support-email">Email</Label>
              <Input
                id="support-email"
                type="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="support-phone">Phone</Label>
              <Input
                id="support-phone"
                value={phone}
                maxLength={30}
                onChange={(event) => setPhone(event.target.value)}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="support-hours">Hours</Label>
              <Input
                id="support-hours"
                value={hours}
                maxLength={120}
                onChange={(event) => setHours(event.target.value)}
              />
            </div>
            <Button
              className="justify-self-start"
              disabled={saveContact.isPending}
              onClick={() => saveContact.mutate()}
            >
              Save contact
            </Button>
          </div>
        </SectionCard>
      </div>
    </div>
  );
}

function shortCode(name: string) {
  return name
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^[_0-9]+|_+$/g, '')
    .slice(0, 60);
}

function DocumentTypeDialog({
  initial,
  onClose,
}: {
  initial: OnboardingDocumentType | null;
  onClose: () => void;
}) {
  const invalidate = useInvalidate();
  const editing = Boolean(initial);
  const [form, setForm] = useState<OnboardingDocumentType>(
    initial ?? {
      key: '',
      label: '',
      description: '',
      required: false,
      active: true,
      sort_order: 100,
    },
  );
  const keyValid = /^[A-Z][A-Z0-9_]{1,62}$/.test(form.key);
  const save = useMutation({
    mutationFn: () => saveOnboardingDocumentType(form),
    onSuccess: () => {
      toast.add({ type: 'success', title: 'Document type saved' });
      void invalidate();
      onClose();
    },
    onError: (error) =>
      toast.add({ type: 'error', title: 'Not saved', description: errorText(error) }),
  });
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>{editing ? `Edit ${initial?.label}` : 'Add a document type'}</DialogTitle>
          <DialogDescription>
            Required documents must be uploaded before a dealership can submit onboarding. Turning
            one off keeps every file already uploaded.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <div className="grid gap-3 sm:grid-cols-[1fr_120px]">
            <div className="grid gap-1.5">
              <Label htmlFor="doc-label">Name</Label>
              <Input
                id="doc-label"
                value={form.label}
                maxLength={120}
                onChange={(event) =>
                  setForm({
                    ...form,
                    label: event.target.value,
                    // A new type gets its short code from the name; a saved one keeps it.
                    key: editing ? form.key : shortCode(event.target.value),
                  })
                }
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="doc-order">Order</Label>
              <Input
                id="doc-order"
                type="number"
                value={form.sort_order}
                onChange={(event) => setForm({ ...form, sort_order: Number(event.target.value) })}
              />
            </div>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="doc-key">Short code</Label>
            <Input
              id="doc-key"
              value={form.key}
              disabled={editing}
              placeholder="e.g. TRADE_LICENCE"
              className="font-mono"
              onChange={(event) =>
                setForm({
                  ...form,
                  key: event.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_'),
                })
              }
            />
            <span className="text-xs text-muted-foreground">
              Filled in from the name. It is stored with each file and cannot change later.
            </span>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="doc-description">What to upload</Label>
            <Textarea
              id="doc-description"
              rows={2}
              maxLength={500}
              value={form.description ?? ''}
              onChange={(event) => setForm({ ...form, description: event.target.value })}
            />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <Switch
              checked={form.required}
              onCheckedChange={(checked) => setForm({ ...form, required: checked })}
            />
            Required to submit
          </label>
          <label className="flex items-center gap-2 text-sm">
            <Switch
              checked={form.active}
              onCheckedChange={(checked) => setForm({ ...form, active: checked })}
            />
            Shown to dealerships
          </label>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={save.isPending || !keyValid || form.label.trim().length < 2}
            onClick={() => save.mutate()}
          >
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function OnboardingTab({ types }: { types: OnboardingDocumentType[] }) {
  const [editing, setEditing] = useState<OnboardingDocumentType | 'new' | null>(null);
  return (
    <SectionCard
      title="Onboarding documents"
      description="What a new dealership uploads before its onboarding can be reviewed."
      flush
      action={
        <Button size="sm" onClick={() => setEditing('new')}>
          <Plus className="size-4" /> Add type
        </Button>
      }
    >
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Order</TableHead>
            <TableHead>Document</TableHead>
            <TableHead>Required</TableHead>
            <TableHead>Shown</TableHead>
            <TableHead className="text-right">
              <span className="sr-only">Edit</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {types.map((type) => (
            <TableRow key={type.key}>
              <TableCell className="tabular-nums">{type.sort_order}</TableCell>
              <TableCell>
                <p className="font-medium">{type.label}</p>
                {type.description ? (
                  <p className="max-w-md text-xs text-muted-foreground">{type.description}</p>
                ) : null}
              </TableCell>
              <TableCell>
                {type.required ? (
                  <Badge>Required</Badge>
                ) : (
                  <Badge variant="outline">Optional</Badge>
                )}
              </TableCell>
              <TableCell>
                <Badge variant={type.active ? 'success' : 'secondary'}>
                  {type.active ? 'Yes' : 'Hidden'}
                </Badge>
              </TableCell>
              <TableCell className="text-right">
                <Button size="sm" variant="ghost" onClick={() => setEditing(type)}>
                  Edit
                </Button>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {editing ? (
        <DocumentTypeDialog
          initial={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </SectionCard>
  );
}

function SeatRow({ seat }: { seat: PlatformSettings['seat_defaults'][number] }) {
  const invalidate = useInvalidate();
  const [value, setValue] = useState(seat.max_users === null ? '' : String(seat.max_users));
  const parsed = value.trim() === '' ? null : Number(value);
  const valid = parsed === null || (Number.isInteger(parsed) && parsed >= 1 && parsed <= 100_000);
  const save = useMutation({
    mutationFn: () => saveSeatDefault(seat.role_key, parsed),
    onSuccess: () => {
      toast.add({ type: 'success', title: `${seat.role_name} default saved` });
      void invalidate();
    },
    onError: (error) =>
      toast.add({ type: 'error', title: 'Not saved', description: errorText(error) }),
  });
  return (
    <TableRow>
      <TableCell className="font-medium">{seat.role_name}</TableCell>
      <TableCell className="text-xs text-muted-foreground">
        {seat.role_group.toLowerCase()}
      </TableCell>
      <TableCell className="text-xs text-muted-foreground">
        per {seat.limit_scope === 'BRANCH' ? 'branch' : 'dealership'}
      </TableCell>
      <TableCell>
        <Input
          type="number"
          min={1}
          className="w-28"
          placeholder="No limit"
          value={value}
          aria-label={`Seat limit for ${seat.role_name}`}
          onChange={(event) => setValue(event.target.value)}
        />
      </TableCell>
      <TableCell className="text-right">
        <Button
          size="sm"
          variant="outline"
          disabled={!valid || save.isPending || parsed === seat.max_users}
          onClick={() => save.mutate()}
        >
          Save
        </Button>
      </TableCell>
    </TableRow>
  );
}

function SeatsTab({ seats }: { seats: PlatformSettings['seat_defaults'] }) {
  return (
    <SectionCard
      title="Seat defaults for new dealerships"
      description="How many users of each role a new dealership may have. Existing dealerships keep their own limits, set on the dealership page. Leave empty for no limit."
      flush
    >
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Role</TableHead>
            <TableHead>Group</TableHead>
            <TableHead>Counted</TableHead>
            <TableHead>Most users</TableHead>
            <TableHead className="text-right">
              <span className="sr-only">Save</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {seats.map((seat) => (
            <SeatRow key={`${seat.role_key}:${seat.max_users ?? 'none'}`} seat={seat} />
          ))}
        </TableBody>
      </Table>
    </SectionCard>
  );
}

/** Platform Settings: global defaults only. Dealership settings stay with each dealership. */
export function PlatformSettingsWorkspace({ spec }: { spec: PageSpec }) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const initial = searchParams.get('view');
  const [view, setView] = useState<View>(
    initial === 'onboarding' || initial === 'seats' ? initial : 'general',
  );
  const query = useQuery({
    queryKey: ['platform-settings'],
    queryFn: ({ signal }) => fetchPlatformSettings(signal),
  });
  if (query.isPending) return <DealershipDetailSkeleton />;
  if (query.isError || !query.data)
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          title="Platform settings are unavailable"
          description="Try again. If it keeps failing, sign out and in again."
          onRetry={() => void query.refetch()}
        />
      </PageShell>
    );
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="Platform-wide defaults and limits. Nothing here changes a single dealership's own configuration."
      />
      <UnderlineTabs
        ariaLabel="Platform settings sections"
        value={view}
        onValueChange={(value) => {
          setView(value as View);
          replaceQueryString(pathname, value === 'general' ? '' : `view=${value}`);
        }}
        tabs={[
          { value: 'general', label: 'General' },
          { value: 'onboarding', label: 'Onboarding documents' },
          { value: 'seats', label: 'Seat defaults' },
        ]}
      />
      {view === 'general' ? (
        <GeneralTab key={query.dataUpdatedAt} settings={query.data.settings} />
      ) : view === 'onboarding' ? (
        <OnboardingTab types={query.data.document_types} />
      ) : (
        <SeatsTab seats={query.data.seat_defaults} />
      )}
    </PageShell>
  );
}
