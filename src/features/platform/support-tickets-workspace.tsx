'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  CircleCheck,
  LifeBuoy,
  Lock,
  Mail,
  MessageCircleQuestion,
  Phone,
  RotateCcw,
  Search,
  Siren,
  Timer,
} from 'lucide-react';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { TablePagination } from '@/components/shared/table-pagination';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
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
import {
  replyPlatformTicket,
  setPlatformTicketSolved,
  ticketErrors,
  ticketKindKeys,
  ticketKinds,
  usePlatformTicket,
  usePlatformTickets,
  type PlatformTicket,
  type TicketKind,
  type TicketView,
} from '@/features/support/support-ticket-api';
import {
  minutesText,
  TicketStatusBadge,
  TicketThread,
  waitText,
} from '@/features/support/ticket-parts';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { PageSpec } from '@/lib/domain';
import { formatDateTime, formatDayMonth, formatNumber, humanizeEnum } from '@/lib/format';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { usePlatformRealtimeInvalidation } from '@/lib/realtime/use-realtime-invalidation';
import { PlatformBody } from './platform-page-parts';
import { platformErrorText } from './reason-dialog';

const views: Array<[TicketView, string]> = [
  ['REPLY', 'Needs an answer'],
  ['WAITING', 'Waiting for them'],
  ['SOLVED', 'Solved'],
  ['ALL', 'All'],
];
const emptyText: Record<TicketView, string> = {
  REPLY: 'Every ticket is answered',
  WAITING: 'Nobody has to write back',
  SOLVED: 'Nothing solved yet',
  ALL: 'No tickets yet',
};

/** `/super-admin/support-tickets`: every message a dealership wrote to us, and our answers. */
export function SupportTicketsWorkspace({ spec }: { spec: PageSpec }) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const openId = searchParams.get('ticket');
  const [view, setView] = useState<TicketView>('REPLY');
  const [category, setCategory] = useState<TicketKind | null>(null);
  const [text, setText] = useState('');
  const [page, setPage] = useState(1);
  const search = useDebouncedValue(text.trim(), 300);
  const query = usePlatformTickets(view, search, category, page);
  usePlatformRealtimeInvalidation([
    {
      resource: 'support',
      queryKeys: [['platform-support-tickets'], ['platform-support-ticket']],
    },
  ]);
  const show = (id: string | null) => {
    const params = new URLSearchParams(searchParams);
    if (id) params.set('ticket', id);
    else params.delete('ticket');
    replaceQueryString(pathname, params.toString());
  };
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="Everything dealerships write to you from Help & support."
      />
      <PlatformBody query={query} what="Support Tickets" reference="GDM-PLATFORM-TICKETS">
        {(data) => (
          <>
            <KpiGrid
              metrics={[
                {
                  label: 'Need an answer',
                  value: formatNumber(data.summary.needs_reply),
                  helper: data.summary.oldest
                    ? `The oldest waits ${waitText(data.summary.oldest).toLowerCase()}`
                    : 'Nobody is waiting',
                  icon: MessageCircleQuestion,
                  tone: 'amber',
                },
                {
                  label: 'Urgent',
                  value: formatNumber(data.summary.urgent),
                  helper: 'They cannot work',
                  icon: Siren,
                  tone: 'rose',
                },
                {
                  label: 'First answer after',
                  value:
                    data.summary.first_reply_minutes === null
                      ? 'Not known'
                      : minutesText(data.summary.first_reply_minutes),
                  helper: 'Usual wait, last 30 days',
                  icon: Timer,
                  tone: 'blue',
                },
                {
                  label: 'Solved',
                  value: formatNumber(data.summary.solved_30d),
                  helper: 'Last 30 days',
                  icon: CircleCheck,
                  tone: 'emerald',
                },
              ]}
            />
            <div className="grid gap-4 xl:grid-cols-[3fr_2fr]">
              <SectionCard title="Last 14 days" description="Tickets that came in and were solved.">
                <EChart
                  kind="bar"
                  className="h-52"
                  seriesNames={['Came in', 'Solved']}
                  colors={['#f59e0b', '#10b981']}
                  data={data.days.map((row) => ({
                    name: formatDayMonth(row.day),
                    value: row.came,
                    secondary: row.solved,
                  }))}
                />
              </SectionCard>
              <SectionCard title="What they write about" description="Last 30 days.">
                {data.about.length ? (
                  <EChart
                    kind="bar"
                    horizontal
                    className="h-52"
                    seriesNames={['Tickets']}
                    data={data.about.map((row) => ({
                      name: ticketKinds[row.category],
                      value: row.count,
                      color: '#2563eb',
                    }))}
                  />
                ) : (
                  <EmptyState bare title="Nothing in the last 30 days" />
                )}
              </SectionCard>
            </div>
            <SectionCard title="Tickets" flush>
              <div className="flex flex-wrap items-center gap-3 px-4 pt-3">
                <UnderlineTabs
                  className="min-w-0 flex-1"
                  ariaLabel="Tickets"
                  value={view}
                  onValueChange={(value) => {
                    setView(value);
                    setPage(1);
                  }}
                  tabs={views.map(([value, label]) => ({
                    value,
                    label,
                    count: data.counts[value],
                  }))}
                />
                <Select
                  value={category ?? 'ALL'}
                  onValueChange={(value) => {
                    setCategory(value === 'ALL' ? null : (value as TicketKind));
                    setPage(1);
                  }}
                >
                  <SelectTrigger className="w-52" aria-label="About">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="ALL">About anything</SelectItem>
                    {ticketKindKeys.map((key) => (
                      <SelectItem key={key} value={key}>
                        {ticketKinds[key]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <div className="relative w-full sm:w-64">
                  <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    className="pl-9"
                    aria-label="Search tickets"
                    placeholder="Dealership, person, title, T-1001"
                    maxLength={120}
                    value={text}
                    onChange={(event) => {
                      setText(event.target.value);
                      setPage(1);
                    }}
                  />
                </div>
              </div>
              {data.rows.length ? (
                <>
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Ticket</TableHead>
                          <TableHead>Dealership</TableHead>
                          <TableHead>About</TableHead>
                          <TableHead>Status</TableHead>
                          <TableHead>Waiting</TableHead>
                          <TableHead>Last message</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {data.rows.map((row) => (
                          <TableRow
                            key={row.id}
                            className="cursor-pointer"
                            onClick={() => show(row.id)}
                          >
                            <TableCell className="max-w-80">
                              <button
                                type="button"
                                className="block max-w-full truncate text-left font-medium text-blue-700 hover:underline"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  show(row.id);
                                }}
                              >
                                {row.subject}
                              </button>
                              <span className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground">
                                T-{row.number}
                                {row.urgent ? <Badge variant="destructive">Urgent</Badge> : null}
                              </span>
                            </TableCell>
                            <TableCell>
                              <p className="font-medium">{row.dealer}</p>
                              <p className="text-xs text-muted-foreground">
                                {row.by ?? 'Someone who left'}
                                {row.dealer_status === 'ACTIVE'
                                  ? ''
                                  : ` · ${humanizeEnum(row.dealer_status)}`}
                              </p>
                            </TableCell>
                            <TableCell>{ticketKinds[row.category]}</TableCell>
                            <TableCell>
                              <TicketStatusBadge status={row.status} side="platform" />
                            </TableCell>
                            <TableCell>
                              {row.waiting_since ? waitText(row.waiting_since) : '—'}
                            </TableCell>
                            <TableCell>{formatDateTime(row.last_message_at)}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                  <TablePagination
                    page={page}
                    pageSize={25}
                    total={data.counts[view]}
                    onPageChange={setPage}
                  />
                </>
              ) : (
                <EmptyState
                  bare
                  icon={LifeBuoy}
                  title={search || category ? 'No ticket matches this' : emptyText[view]}
                />
              )}
            </SectionCard>
          </>
        )}
      </PlatformBody>
      <Sheet open={Boolean(openId)} onOpenChange={(open) => (open ? null : show(null))}>
        <SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-xl">
          {openId ? <TicketPanel key={openId} id={openId} /> : null}
        </SheetContent>
      </Sheet>
    </PageShell>
  );
}

function TicketPanel({ id }: { id: string }) {
  const ticket = usePlatformTicket(id);
  const data = ticket.data;
  return (
    <>
      <SheetHeader className="border-b">
        <SheetTitle className="break-words pr-6">{data?.subject ?? 'Ticket'}</SheetTitle>
        <SheetDescription asChild>
          <div className="flex flex-wrap items-center gap-2">
            {data ? (
              <>
                <TicketStatusBadge status={data.status} side="platform" />
                {data.urgent ? <Badge variant="destructive">Urgent</Badge> : null}
                <span className="text-xs">
                  T-{data.number} · {ticketKinds[data.category]}
                </span>
              </>
            ) : (
              'What they wrote and what you answered'
            )}
          </div>
        </SheetDescription>
      </SheetHeader>
      {data ? (
        <>
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
            <WhoWrote ticket={data} />
            <TicketThread messages={data.messages} side="platform" />
          </div>
          <AnswerBox ticket={data} />
        </>
      ) : ticket.isError ? (
        <ErrorState
          className="border-0"
          title={platformErrorText(ticket.error, ticketErrors, 'The ticket could not be loaded')}
          onRetry={() => void ticket.refetch()}
          retrying={ticket.isFetching}
        />
      ) : (
        <div className="space-y-3 p-4">
          <Skeleton className="h-24" />
          <Skeleton className="h-32" />
        </div>
      )}
    </>
  );
}

function WhoWrote({ ticket }: { ticket: PlatformTicket }) {
  const { dealer, person } = ticket;
  return (
    <div className="space-y-2 rounded-xl border p-3 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <Link
            className="font-semibold text-blue-700 hover:underline"
            href={`/super-admin/dealerships/${dealer.id}`}
          >
            {dealer.name}
          </Link>
          <p className="text-xs text-muted-foreground">
            {[humanizeEnum(dealer.status), dealer.plan ?? 'No plan'].join(' · ')}
            {ticket.others_open
              ? ` · ${ticket.others_open} more open ticket${ticket.others_open === 1 ? '' : 's'}`
              : ''}
          </p>
        </div>
        <Button asChild size="sm" variant="outline">
          <Link href="/super-admin/support-sessions">Ask for a support visit</Link>
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t pt-2 text-xs text-muted-foreground">
        <span className="font-medium text-heading">
          {person?.name ?? 'Someone who left'}
          {person?.role ? ` · ${person.role}` : ''}
        </span>
        {person?.phone ? (
          <a
            className="inline-flex items-center gap-1 hover:underline"
            href={`tel:${person.phone}`}
          >
            <Phone className="size-3.5" /> {person.phone}
          </a>
        ) : null}
        {person?.email ? (
          <a
            className="inline-flex items-center gap-1 hover:underline"
            href={`mailto:${person.email}`}
          >
            <Mail className="size-3.5" /> {person.email}
          </a>
        ) : null}
        {ticket.page_path ? <span>Written on {ticket.page_path}</span> : null}
      </div>
    </div>
  );
}

function AnswerBox({ ticket }: { ticket: PlatformTicket }) {
  const client = useQueryClient();
  const [body, setBody] = useState('');
  const [note, setNote] = useState(false);
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ['platform-support-tickets'] });
    return client.invalidateQueries({ queryKey: ['platform-support-ticket', ticket.id] });
  };
  const send = useMutation({
    meta: { toast: false },
    mutationFn: (solve: boolean) =>
      replyPlatformTicket(ticket.id, body.trim(), { note, solve }, requestId),
    onSuccess: () => {
      toast.add(
        note
          ? { type: 'success', title: 'Private note saved' }
          : { type: 'success', title: 'Answer sent', description: 'They are told now.' },
      );
      setBody('');
      setNote(false);
      setRequestId(crypto.randomUUID());
      return refresh();
    },
  });
  const solved = useMutation({
    meta: { toast: false },
    mutationFn: (value: boolean) => setPlatformTicketSolved(ticket.id, value),
    onSuccess: refresh,
  });
  const busy = send.isPending || solved.isPending;
  const failed = send.error ?? solved.error;
  const closed = ticket.status === 'SOLVED';
  return (
    <form
      className="grid gap-2 border-t p-4"
      onSubmit={(event) => {
        event.preventDefault();
        send.mutate(false);
      }}
    >
      <Label htmlFor="ticket-answer" className="sr-only">
        {note ? 'Private note' : 'Your answer'}
      </Label>
      <Textarea
        id="ticket-answer"
        rows={4}
        maxLength={4000}
        className={note ? 'bg-amber-50' : undefined}
        placeholder={note ? 'Only Super Admins see this' : 'Write your answer'}
        value={body}
        onChange={(event) => setBody(event.target.value)}
      />
      {failed ? (
        <p role="alert" className="text-sm text-destructive">
          {platformErrorText(failed, ticketErrors, 'It was not saved. Try again.')}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <Checkbox checked={note} onCheckedChange={(value) => setNote(value === true)} />
          <Lock className="size-3.5" aria-hidden />
          Private note
        </label>
        <div className="flex flex-wrap gap-2">
          {closed ? (
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => solved.mutate(false)}
            >
              <RotateCcw className="size-4" />
              Open again
            </Button>
          ) : note ? null : (
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => (body.trim() ? send.mutate(true) : solved.mutate(true))}
            >
              <CircleCheck className="size-4" />
              {body.trim() ? 'Send and mark solved' : 'Mark solved'}
            </Button>
          )}
          <Button type="submit" disabled={busy || !body.trim()}>
            {send.isPending ? 'Sending…' : note ? 'Save note' : 'Send answer'}
          </Button>
        </div>
      </div>
    </form>
  );
}
