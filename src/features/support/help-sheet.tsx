'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ChevronRight, LifeBuoy, Mail, Phone, Plus } from 'lucide-react';
import { usePathname } from 'next/navigation';
import { useState } from 'react';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { TablePagination } from '@/components/shared/table-pagination';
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
import { Textarea } from '@/components/ui/textarea';
import { platformErrorText } from '@/features/platform/reason-dialog';
import { formatDateTime } from '@/lib/format';
import {
  createTicket,
  replyMyTicket,
  solveMyTicket,
  ticketErrors,
  ticketKindKeys,
  ticketKinds,
  ticketsNotAllowed,
  useMyTicket,
  useMyTickets,
  type MyTickets,
  type TicketKind,
} from './support-ticket-api';
import { TicketStatusBadge, TicketThread } from './ticket-parts';

type View = { name: 'list' } | { name: 'new' } | { name: 'ticket'; id: string };

/**
 * Help & support: write to Go Digital Marketing and read the answers. Every role has it, and so
 * does an owner who is still waiting for approval, so it needs no workspace session.
 */
export function HelpSheet({
  open,
  onOpenChange,
  ticketId = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  ticketId?: string | null;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-md">
        {/* Mounted only while open, so it always starts on the list. */}
        {open ? <HelpBody key={ticketId ?? 'list'} ticketId={ticketId} /> : null}
      </SheetContent>
    </Sheet>
  );
}

function HelpBody({ ticketId }: { ticketId: string | null }) {
  const [view, setView] = useState<View>(
    ticketId ? { name: 'ticket', id: ticketId } : { name: 'list' },
  );
  const [page, setPage] = useState(1);
  const tickets = useMyTickets(page, view.name !== 'ticket');
  const back = () => setView({ name: 'list' });
  if (view.name === 'ticket') return <TicketView id={view.id} onBack={back} />;
  if (view.name === 'new')
    return <NewTicket onBack={back} onSent={(id) => setView({ name: 'ticket', id })} />;
  return (
    <>
      <SheetHeader className="border-b">
        <SheetTitle>Help & support</SheetTitle>
        <SheetDescription>
          Write to Go Digital Marketing. We answer here and by email.
        </SheetDescription>
      </SheetHeader>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {tickets.data ? (
          tickets.data.rows.length ? (
            <>
              <TicketList tickets={tickets.data} onOpen={(id) => setView({ name: 'ticket', id })} />
              {tickets.data.total > 25 ? (
                <TablePagination
                  page={page}
                  pageSize={25}
                  total={tickets.data.total}
                  onPageChange={setPage}
                />
              ) : null}
            </>
          ) : (
            <EmptyState
              bare
              icon={LifeBuoy}
              title="No tickets yet"
              description="Is something not working, or do you have a question? Write to us."
            />
          )
        ) : tickets.isError ? (
          ticketsNotAllowed(tickets.error) ? (
            <EmptyState
              bare
              title="Please ask your dealership’s owner"
              description="Your account is not open at the moment, so only the owner can write to us."
            />
          ) : (
            <ErrorState
              className="border-0"
              title="Your tickets could not be loaded"
              onRetry={() => void tickets.refetch()}
              retrying={tickets.isFetching}
            />
          )
        ) : (
          <div className="space-y-2 p-4">
            <Skeleton className="h-16" />
            <Skeleton className="h-16" />
          </div>
        )}
      </div>
      {tickets.data ? (
        <div className="space-y-3 border-t p-4">
          <Button className="w-full" onClick={() => setView({ name: 'new' })}>
            <Plus className="size-4" />
            Write to us
          </Button>
          <Contact contact={tickets.data.contact} />
        </div>
      ) : null}
    </>
  );
}

function Contact({ contact }: { contact: MyTickets['contact'] }) {
  if (!contact?.email && !contact?.phone) return null;
  return (
    <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
      {contact.phone ? (
        <a
          className="inline-flex items-center gap-1.5 hover:underline"
          href={`tel:${contact.phone}`}
        >
          <Phone className="size-3.5" /> {contact.phone}
        </a>
      ) : null}
      {contact.email ? (
        <a
          className="inline-flex items-center gap-1.5 hover:underline"
          href={`mailto:${contact.email}`}
        >
          <Mail className="size-3.5" /> {contact.email}
        </a>
      ) : null}
      {contact.hours ? <span>{contact.hours}</span> : null}
    </div>
  );
}

function TicketList({ tickets, onOpen }: { tickets: MyTickets; onOpen: (id: string) => void }) {
  return (
    <ul className="divide-y">
      {tickets.rows.map((row) => (
        <li key={row.id}>
          <button
            type="button"
            onClick={() => onOpen(row.id)}
            className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none"
          >
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-2">
                {row.unread ? (
                  <span className="size-2 shrink-0 rounded-full bg-blue-600" aria-label="New" />
                ) : null}
                <span className="truncate text-sm font-medium text-heading">{row.subject}</span>
              </span>
              <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                T-{row.number} · {formatDateTime(row.last_message_at)}
                {tickets.sees_all && !row.mine ? ` · ${row.by ?? 'Someone who left'}` : ''}
              </span>
            </span>
            <TicketStatusBadge status={row.status} side="dealership" />
            <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
          </button>
        </li>
      ))}
    </ul>
  );
}

function BackButton({ onBack }: { onBack: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="-ml-2 h-7 w-fit px-2 text-xs"
      onClick={onBack}
    >
      <ArrowLeft className="size-3.5" />
      All tickets
    </Button>
  );
}

function NewTicket({ onBack, onSent }: { onBack: () => void; onSent: (id: string) => void }) {
  const client = useQueryClient();
  const page = usePathname();
  const [requestId] = useState(() => crypto.randomUUID());
  const [category, setCategory] = useState<TicketKind>('PROBLEM');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [urgent, setUrgent] = useState(false);
  const send = useMutation({
    meta: { toast: false },
    mutationFn: () =>
      createTicket({
        subject: subject.trim(),
        body: body.trim(),
        category,
        urgent,
        page,
        requestId,
      }),
    onSuccess: (ticket) => {
      void client.invalidateQueries({ queryKey: ['my-support-tickets'] });
      onSent(ticket.id);
    },
  });
  return (
    <>
      <SheetHeader className="border-b">
        <BackButton onBack={onBack} />
        <SheetTitle>Write to us</SheetTitle>
        <SheetDescription>
          {page.startsWith('/access')
            ? 'We answer here and by email.'
            : 'For a new password or more access, your Client Admin is faster.'}
        </SheetDescription>
      </SheetHeader>
      <form
        className="flex min-h-0 flex-1 flex-col"
        onSubmit={(event) => {
          event.preventDefault();
          send.mutate();
        }}
      >
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
          <div className="grid gap-1.5">
            <Label htmlFor="ticket-kind">What is it about?</Label>
            <Select value={category} onValueChange={(value) => setCategory(value as TicketKind)}>
              <SelectTrigger id="ticket-kind" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ticketKindKeys.map((key) => (
                  <SelectItem key={key} value={key}>
                    {ticketKinds[key]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="ticket-subject">Short title</Label>
            <Input
              id="ticket-subject"
              maxLength={140}
              placeholder="Calls do not start"
              value={subject}
              onChange={(event) => setSubject(event.target.value)}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="ticket-body">What happened?</Label>
            <Textarea
              id="ticket-body"
              rows={7}
              maxLength={4000}
              placeholder="What you pressed, what you expected, and what you saw"
              value={body}
              onChange={(event) => setBody(event.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              Please never write a password or a one-time code here.
            </p>
          </div>
          <label className="flex items-start gap-2 text-sm">
            <Checkbox
              className="mt-0.5"
              checked={urgent}
              onCheckedChange={(value) => setUrgent(value === true)}
            />
            <span>
              Urgent
              <span className="block text-xs text-muted-foreground">
                We cannot work until this is fixed
              </span>
            </span>
          </label>
          {send.isError ? (
            <p role="alert" className="text-sm text-destructive">
              {platformErrorText(send.error, ticketErrors, 'It was not sent. Try again.')}
            </p>
          ) : null}
        </div>
        <div className="border-t p-4">
          <Button
            type="submit"
            className="w-full"
            disabled={send.isPending || subject.trim().length < 3 || !body.trim()}
          >
            {send.isPending ? 'Sending…' : 'Send'}
          </Button>
        </div>
      </form>
    </>
  );
}

function TicketView({ id, onBack }: { id: string; onBack: () => void }) {
  const client = useQueryClient();
  const ticket = useMyTicket(id);
  const [body, setBody] = useState('');
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ['my-support-tickets'] });
    return client.invalidateQueries({ queryKey: ['my-support-ticket', id] });
  };
  const reply = useMutation({
    meta: { toast: false },
    mutationFn: () => replyMyTicket(id, body.trim(), requestId),
    onSuccess: () => {
      setBody('');
      setRequestId(crypto.randomUUID());
      return refresh();
    },
  });
  const solve = useMutation({
    meta: { toast: false },
    mutationFn: () => solveMyTicket(id),
    onSuccess: refresh,
  });
  const failed = reply.error ?? solve.error;
  const data = ticket.data;
  const back = () => {
    void client.invalidateQueries({ queryKey: ['my-support-tickets'] });
    onBack();
  };
  return (
    <>
      <SheetHeader className="border-b">
        <BackButton onBack={back} />
        <SheetTitle className="break-words pr-6">{data?.subject ?? 'Your ticket'}</SheetTitle>
        <SheetDescription asChild>
          <div className="flex flex-wrap items-center gap-2">
            {data ? (
              <>
                <TicketStatusBadge status={data.status} side="dealership" />
                {data.urgent ? <Badge variant="destructive">Urgent</Badge> : null}
                <span className="text-xs">
                  T-{data.number} · {ticketKinds[data.category]}
                </span>
              </>
            ) : (
              'Your messages and our answers'
            )}
          </div>
        </SheetDescription>
      </SheetHeader>
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {data ? (
          <TicketThread messages={data.messages} side="dealership" />
        ) : ticket.isError ? (
          <ErrorState
            className="border-0"
            title={platformErrorText(ticket.error, ticketErrors, 'The ticket could not be loaded')}
            onRetry={() => void ticket.refetch()}
            retrying={ticket.isFetching}
          />
        ) : (
          <Skeleton className="h-32" />
        )}
      </div>
      {data ? (
        <form
          className="grid gap-2 border-t p-4"
          onSubmit={(event) => {
            event.preventDefault();
            reply.mutate();
          }}
        >
          <Label htmlFor="ticket-reply" className="sr-only">
            Your message
          </Label>
          <Textarea
            id="ticket-reply"
            rows={3}
            maxLength={4000}
            placeholder={
              data.status === 'SOLVED'
                ? 'Not solved? Write here to open it again'
                : 'Write a message'
            }
            value={body}
            onChange={(event) => setBody(event.target.value)}
          />
          {failed ? (
            <p role="alert" className="text-sm text-destructive">
              {platformErrorText(failed, ticketErrors, 'It was not saved. Try again.')}
            </p>
          ) : null}
          <div className="flex gap-2">
            {data.status === 'SOLVED' ? null : (
              <Button
                type="button"
                variant="outline"
                disabled={solve.isPending || reply.isPending}
                onClick={() => solve.mutate()}
              >
                It is solved
              </Button>
            )}
            <Button
              type="submit"
              className="flex-1"
              disabled={reply.isPending || solve.isPending || !body.trim()}
            >
              {reply.isPending ? 'Sending…' : 'Send'}
            </Button>
          </div>
        </form>
      ) : null}
    </>
  );
}
