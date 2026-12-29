'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Megaphone, Plus, Search } from 'lucide-react';
import { useState } from 'react';
import { FormDialog } from '@/components/shared/form-dialog';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { DatePickerInput } from '@/components/ui/date-picker-input';
import { istToday } from '@/components/ui/day-picker';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import type { PageSpec } from '@/lib/domain';
import { formatDateTime, formatNumber } from '@/lib/format';
import { AnnouncementStrip } from './announcement-bar';
import {
  saveAnnouncement,
  stopAnnouncement,
  useAnnouncements,
  type PlatformAnnouncement,
} from './platform-desk-api';
import { PlatformBody } from './platform-page-parts';
import { platformErrorText } from './reason-dialog';

const stateText = {
  SHOWING: { label: 'Showing now', variant: 'success' },
  PLANNED: { label: 'Planned', variant: 'info' },
  ENDED: { label: 'Ended', variant: 'secondary' },
  STOPPED: { label: 'Stopped', variant: 'secondary' },
} as const;

/** `/super-admin/announcements`: one message across the top of all or chosen dealerships' CRM. */
export function AnnouncementsWorkspace({ spec }: { spec: PageSpec }) {
  const client = useQueryClient();
  const query = useAnnouncements();
  const [editing, setEditing] = useState<PlatformAnnouncement | 'new' | null>(null);
  const refresh = () => client.invalidateQueries({ queryKey: ['platform-announcements'] });
  const stop = useMutation({
    meta: { toast: false },
    mutationFn: stopAnnouncement,
    onSuccess: async () => {
      toast.add({ type: 'success', title: 'Stopped. Nobody sees it any more.' });
      await refresh();
    },
    onError: () => toast.add({ type: 'error', title: 'It could not be stopped. Try again.' }),
  });
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="One message across the top of the CRM, for all dealerships or the ones you choose."
        actions={
          <Button onClick={() => setEditing('new')} disabled={!query.data}>
            <Plus className="size-4" /> New message
          </Button>
        }
      />
      <PlatformBody query={query} what="Announcements" reference="GDM-PLATFORM-ANNOUNCEMENTS">
        {(data) => (
          <>
            {data.rows.length ? (
              <div className="grid gap-4 lg:grid-cols-2">
                {data.rows.map((row) => {
                  const live = row.state === 'SHOWING' || row.state === 'PLANNED';
                  return (
                    <SectionCard
                      key={row.id}
                      title={row.title}
                      description={`${formatDateTime(row.starts_at)} to ${formatDateTime(row.ends_at)}`}
                      action={
                        <Badge variant={stateText[row.state].variant}>
                          {stateText[row.state].label}
                        </Badge>
                      }
                    >
                      <div className="space-y-3">
                        <AnnouncementStrip announcement={row} className="rounded-lg border" />
                        <p className="text-xs text-muted-foreground">
                          {row.audience === 'ADMINS' ? 'Owner and admins of ' : 'Everyone at '}
                          {row.organization_ids
                            ? (row.names ?? 'chosen dealerships')
                            : 'all dealerships'}
                          {` · closed by ${formatNumber(row.closed_by)} ${row.closed_by === 1 ? 'person' : 'people'}`}
                          {row.created_by ? ` · written by ${row.created_by}` : ''}
                        </p>
                        {live ? (
                          <div className="flex gap-2">
                            <Button size="sm" variant="outline" onClick={() => setEditing(row)}>
                              Change
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={stop.isPending}
                              onClick={() => stop.mutate(row.id)}
                            >
                              Stop now
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    </SectionCard>
                  );
                })}
              </div>
            ) : (
              <EmptyState
                icon={Megaphone}
                title="No messages yet"
                description="For example: Update tonight at 10, the CRM stops for 5 minutes."
                action={
                  <Button onClick={() => setEditing('new')}>
                    <Plus className="size-4" /> New message
                  </Button>
                }
              />
            )}
            {editing ? (
              <AnnouncementDialog
                key={editing === 'new' ? 'new' : editing.id}
                row={editing === 'new' ? null : editing}
                dealerships={data.dealerships}
                onClose={() => setEditing(null)}
                onSaved={() => {
                  setEditing(null);
                  void refresh();
                }}
              />
            ) : null}
          </>
        )}
      </PlatformBody>
    </PageShell>
  );
}

/** India time in, India time out, whatever the computer is set to. */
const dayOf = (iso: string) =>
  new Date(iso).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
const timeOf = (iso: string) =>
  new Date(iso).toLocaleTimeString('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
  });
const at = (day: string, time: string) => new Date(`${day}T${time}:00+05:30`).toISOString();

function AnnouncementDialog({
  row,
  dealerships,
  onClose,
  onSaved,
}: {
  row: PlatformAnnouncement | null;
  dealerships: { id: string; name: string }[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [title, setTitle] = useState(row?.title ?? '');
  const [body, setBody] = useState(row?.body ?? '');
  const [tone, setTone] = useState(row?.tone ?? 'INFO');
  const [audience, setAudience] = useState(row?.audience ?? 'EVERYONE');
  const [chosen, setChosen] = useState<string[] | null>(row?.organization_ids ?? null);
  const [now] = useState(() => new Date().toISOString());
  const [startDay, setStartDay] = useState(dayOf(row?.starts_at ?? now));
  const [startTime, setStartTime] = useState(timeOf(row?.starts_at ?? now));
  const [endDay, setEndDay] = useState(dayOf(row?.ends_at ?? now));
  const [endTime, setEndTime] = useState(row ? timeOf(row.ends_at) : '23:59');
  const [search, setSearch] = useState('');
  const [requestId] = useState(() => crypto.randomUUID());
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const found = dealerships.filter((item) =>
    item.name.toLowerCase().includes(search.trim().toLowerCase()),
  );
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={row ? 'Change the message' : 'New message'}
      description="It stays at the top until the person closes it or it ends."
      submitLabel={row ? 'Save' : 'Show it'}
      pending={pending}
      error={error}
      submitDisabled={
        title.trim().length < 3 ||
        chosen?.length === 0 ||
        !startDay ||
        !startTime ||
        !endDay ||
        !endTime
      }
      onSubmit={async (event) => {
        event.preventDefault();
        setPending(true);
        setError(null);
        try {
          await saveAnnouncement({
            id: row?.id ?? null,
            title,
            body,
            tone,
            audience,
            organizationIds: chosen,
            startsAt: at(startDay, startTime),
            endsAt: at(endDay, endTime),
            version: row?.version ?? null,
            requestId,
          });
          toast.add({ type: 'success', title: 'Message saved' });
          onSaved();
        } catch (failure) {
          setError(
            platformErrorText(failure, {
              INVALID_ANNOUNCEMENT:
                'Check the times. It must end after it starts, after now, and within 90 days.',
              ANNOUNCEMENT_CHANGED: 'It was changed or stopped just now. Close and open it again.',
            }),
          );
        } finally {
          setPending(false);
        }
      }}
    >
      <AnnouncementStrip
        announcement={{ title: title || 'Update tonight at 10', body, tone }}
        className="rounded-lg border"
      />
      <div className="grid gap-1.5">
        <Label htmlFor="news-title">Message</Label>
        <Input
          id="news-title"
          maxLength={120}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="news-body">More details (optional)</Label>
        <Textarea
          id="news-body"
          rows={2}
          maxLength={500}
          value={body}
          onChange={(event) => setBody(event.target.value)}
        />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="grid gap-1.5">
          <Label>Colour</Label>
          <Select value={tone} onValueChange={(value) => setTone(value as typeof tone)}>
            <SelectTrigger aria-label="Colour">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="INFO">Blue, for news</SelectItem>
              <SelectItem value="WARNING">Amber, for a warning</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="grid gap-1.5">
          <Label>Who sees it</Label>
          <Select value={audience} onValueChange={(value) => setAudience(value as typeof audience)}>
            <SelectTrigger aria-label="Who sees it">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="EVERYONE">Everyone at the dealership</SelectItem>
              <SelectItem value="ADMINS">Only the owner and admins</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="grid gap-1.5">
          <Label>From</Label>
          <div className="flex gap-2">
            <DatePickerInput id="news-start" value={startDay} onChange={setStartDay} />
            <Input
              type="time"
              className="w-28"
              aria-label="Start time"
              value={startTime}
              onChange={(event) => setStartTime(event.target.value)}
            />
          </div>
        </div>
        <div className="grid gap-1.5">
          <Label>Until</Label>
          <div className="flex gap-2">
            <DatePickerInput id="news-end" value={endDay} min={istToday()} onChange={setEndDay} />
            <Input
              type="time"
              className="w-28"
              aria-label="End time"
              value={endTime}
              onChange={(event) => setEndTime(event.target.value)}
            />
          </div>
        </div>
      </div>
      <div className="grid gap-2">
        <Label>Dealerships</Label>
        <Select
          value={chosen === null ? 'ALL' : 'SOME'}
          onValueChange={(value) => setChosen(value === 'ALL' ? null : [])}
        >
          <SelectTrigger aria-label="Dealerships">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="ALL">All dealerships</SelectItem>
            <SelectItem value="SOME">Only the ones I choose</SelectItem>
          </SelectContent>
        </Select>
        {chosen === null ? null : (
          <div className="rounded-lg border">
            <div className="relative border-b p-2">
              <Search className="absolute left-4 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="h-8 pl-8"
                placeholder={`Search · ${chosen.length} chosen`}
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
            <div className="max-h-44 space-y-0.5 overflow-y-auto p-2">
              {found.map((item) => (
                <label
                  key={item.id}
                  className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-muted/60"
                >
                  <Checkbox
                    checked={chosen.includes(item.id)}
                    onCheckedChange={(on) =>
                      setChosen(
                        on ? [...chosen, item.id] : chosen.filter((value) => value !== item.id),
                      )
                    }
                  />
                  {item.name}
                </label>
              ))}
            </div>
          </div>
        )}
      </div>
    </FormDialog>
  );
}
